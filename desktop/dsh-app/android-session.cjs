'use strict';
// @cmc/session-tools 的主进程放行：父任务在 desktop/main.js 的 chat:api 处理中调用
// handleSession(method, target, body, gatewayRequest)，返回值非 undefined 时直接
// 作为处理结果，未匹配（路由或参数形状不对）一律返回 undefined 交回父层拒绝。
//
// 精确放行插件实际使用的网关路由（服务端真实契约：
// server/src/index.ts 的 move/auto-continue/thread-sections，
// services/threadFast.ts 的 fast，services/threadToolsRoutes.ts 的 side）：
//   GET  /api/projects                          项目清单（与 main 既有 GET 白名单的精确路径重复放行）
//   GET  /api/thread-sections                   分区清单
//   POST /api/threads/:id/move        {projectPath} 或 {sectionId|null}，二选一
//   GET  /api/threads/:id/fast                  会话快模式状态
//   PUT  /api/threads/:id/fast        {fast:boolean}
//   GET  /api/threads/:id/auto-continue         自动续跑状态
//   POST /api/threads/:id/auto-continue {enabled:false} 或 {enabled:true, minutes?:1..720}
//   POST /api/threads/:id/side        {}        创建/取得侧聊并返回其 thread.id
// threadId 形态与 main.js 既有路由一致：[A-Za-z0-9:_-] 或 %3A（冒号的 URL 编码），1..200 长。

const THREAD_PATH = /^\/api\/threads\/((?:[A-Za-z0-9:_-]|%3A){1,200})\/(move|fast|auto-continue|side)$/;
const MAX_BODY_BYTES = 256 * 1024;

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function emptyBody(body) {
  if (body === undefined || body === null) return true;
  const object = plainObject(body);
  return object !== null && Object.keys(object).length === 0;
}

function bodyTooLarge(body) {
  if (body === undefined) return false;
  try {
    return JSON.stringify(body).length > MAX_BODY_BYTES;
  } catch {
    return true;
  }
}

function cleanString(value, max) {
  return typeof value === 'string' && value.length >= 1 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
}

module.exports = async function handleSession(method, target, body, gatewayRequest) {
  if (typeof gatewayRequest !== 'function' || typeof method !== 'string' || typeof target !== 'string') return undefined;
  if (bodyTooLarge(body)) return undefined;

  if (method === 'GET' && target === '/api/projects') {
    return emptyBody(body) ? gatewayRequest('GET', target) : undefined;
  }
  if (method === 'GET' && target === '/api/thread-sections') {
    return emptyBody(body) ? gatewayRequest('GET', target) : undefined;
  }

  const match = THREAD_PATH.exec(target);
  if (!match) return undefined;
  const action = match[2];

  if (action === 'fast') {
    if (method === 'GET') return emptyBody(body) ? gatewayRequest('GET', target) : undefined;
    if (method !== 'PUT') return undefined;
    const request = plainObject(body);
    if (!request || Object.keys(request).length !== 1 || typeof request.fast !== 'boolean') return undefined;
    return gatewayRequest('PUT', target, {fast: request.fast});
  }

  if (action === 'auto-continue') {
    if (method === 'GET') return emptyBody(body) ? gatewayRequest('GET', target) : undefined;
    if (method !== 'POST') return undefined;
    const request = plainObject(body);
    if (!request || typeof request.enabled !== 'boolean') return undefined;
    const keys = Object.keys(request);
    if (!keys.every((key) => key === 'enabled' || key === 'minutes')) return undefined;
    if (!request.enabled) {
      return keys.length === 1 ? gatewayRequest('POST', target, {enabled: false}) : undefined;
    }
    if (request.minutes !== undefined && (!Number.isInteger(request.minutes) || request.minutes < 1 || request.minutes > 720)) return undefined;
    return gatewayRequest('POST', target, request.minutes === undefined ? {enabled: true} : {enabled: true, minutes: request.minutes});
  }

  if (action === 'move') {
    if (method !== 'POST') return undefined;
    const request = plainObject(body);
    if (!request || Object.keys(request).length !== 1) return undefined;
    if ('projectPath' in request) {
      return cleanString(request.projectPath, 4096)
        ? gatewayRequest('POST', target, {projectPath: request.projectPath})
        : undefined;
    }
    if ('sectionId' in request) {
      return request.sectionId === null || cleanString(request.sectionId, 200)
        ? gatewayRequest('POST', target, {sectionId: request.sectionId})
        : undefined;
    }
    return undefined;
  }

  // action === 'side'
  if (method !== 'POST' || !emptyBody(body)) return undefined;
  return gatewayRequest('POST', target, {});
};
