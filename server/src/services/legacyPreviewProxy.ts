import type { FastifyReply } from 'fastify';
import {
  applyPreviewSecurityHeaders,
  effectivePort,
  localTarget,
  lookupIssuedPreviewGrant,
} from './previewProxy.js';

export const LEGACY_PREVIEW_TIMEOUT_MS = 15_000;
export const LEGACY_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;

export type LegacyPreviewProxyOptions = {
  gatewayPorts?: () => number[];
  forbiddenControlPorts?: () => number[];
  timeoutMs?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

const LEGACY_TARGET_DENIED = '旧预览代理只允许访问本网关已签发的预览地址';

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: unknown; code?: unknown; cause?: { name?: unknown; code?: unknown } };
  const name = typeof err.name === 'string' ? err.name : typeof err.cause?.name === 'string' ? err.cause.name : '';
  const code = typeof err.code === 'string' ? err.code : typeof err.cause?.code === 'string' ? err.cause.code : '';
  return name === 'TimeoutError' || name === 'AbortError' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT' || code === 'ETIMEDOUT';
}

async function readBoundedResponse(
  response: Response,
  maxBytes: number,
): Promise<{ tooLarge: true } | { tooLarge: false; buffer: Buffer }> {
  const rawLength = response.headers.get('content-length');
  if (rawLength !== null) {
    const declared = Number(rawLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return { tooLarge: true };
    }
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.byteLength > maxBytes ? { tooLarge: true } : { tooLarge: false, buffer };
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        return { tooLarge: true };
      }
      total += value.byteLength;
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return { tooLarge: false, buffer: Buffer.concat(chunks, total) };
}

function positivePorts(values: number[] | undefined): number[] {
  return (values ?? []).filter((value) => Number.isInteger(value) && value > 0);
}

/**
 * legacy /preview/proxy：旧安卓 GatewayClient 的 URL 代理。
 *
 * 它不再直接访问任意本机端口：目标必须是本网关已经签发过能力的站点预览地址
 * （/preview/site/<id>/...），随后只把请求转给该授权记录里的上游开发服。
 * 文件预览本身已有可直接打开的地址，不经过这里。仍禁止跳转、限制超时与响应
 * 体上限，并复用与 preview/site 相同的 CSP 沙箱头。
 */
export async function handleLegacyPreviewProxy(
  reply: FastifyReply,
  rawUrl: string,
  options: LegacyPreviewProxyOptions = {},
): Promise<unknown> {
  let target: URL;
  try {
    target = localTarget(rawUrl);
  } catch {
    return reply.code(400).send({ error: '只允许代理电脑本机 HTTP 或 HTTPS 预览服务' });
  }

  const port = effectivePort(target);
  const forbiddenPorts = positivePorts(options.forbiddenControlPorts?.());
  if (forbiddenPorts.includes(port)) {
    return reply.code(403).send({ error: '禁止通过预览代理访问本机管理服务' });
  }

  const gatewayPorts = positivePorts(options.gatewayPorts?.());
  if (!gatewayPorts.includes(port)) {
    return reply.code(403).send({ error: LEGACY_TARGET_DENIED });
  }

  const grant = lookupIssuedPreviewGrant(target.pathname, options.now?.() ?? Date.now());
  if (grant.state === 'expired') {
    return reply.code(410).send({ error: '预览已过期，请重新打开。' });
  }
  if (grant.state !== 'valid') {
    return reply.code(403).send({ error: LEGACY_TARGET_DENIED });
  }
  if (grant.kind !== 'site') {
    return reply.code(403).send({ error: '文件预览请直接打开已签发的预览地址' });
  }

  // The grant fixates the upstream origin; a path that would resolve away from
  // it (e.g. a protocol-relative "//host/path") is refused rather than followed.
  const origin = new URL(grant.origin);
  if (gatewayPorts.includes(effectivePort(origin))) {
    return reply.code(403).send({ error: LEGACY_TARGET_DENIED });
  }
  let upstream: URL;
  try {
    upstream = localTarget(new URL(grant.subpath + target.search, origin).href);
  } catch {
    return reply.code(400).send({ error: '只允许代理电脑本机 HTTP 或 HTTPS 预览服务' });
  }
  if (upstream.origin !== origin.origin || forbiddenPorts.includes(effectivePort(upstream))) {
    return reply.code(403).send({ error: LEGACY_TARGET_DENIED });
  }

  const timeoutMs = options.timeoutMs ?? LEGACY_PREVIEW_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? LEGACY_PREVIEW_MAX_BYTES;
  const fetchImpl = options.fetchImpl ?? fetch;

  let response: Response;
  try {
    response = await fetchImpl(upstream, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (isTimeoutError(error)) {
      return reply.code(504).send({ error: '预览服务响应超时' });
    }
    return reply.code(502).send({ error: '预览服务暂不可用' });
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    return reply.code(403).send({ error: '预览代理不支持重定向' });
  }

  let bodyResult: { tooLarge: true } | { tooLarge: false; buffer: Buffer };
  try {
    bodyResult = await readBoundedResponse(response, maxBytes);
  } catch (error) {
    if (isTimeoutError(error)) {
      return reply.code(504).send({ error: '预览服务响应超时' });
    }
    return reply.code(502).send({ error: '预览服务暂不可用' });
  }

  if (bodyResult.tooLarge) {
    return reply.code(413).send({ error: '预览响应过大' });
  }

  const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
  reply
    .code(response.status)
    .type(contentType)
    .header('Cache-Control', 'no-store');
  applyPreviewSecurityHeaders(reply, contentType);
  return reply.send(bodyResult.buffer);
}
