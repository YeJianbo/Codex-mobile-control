'use strict';

/**
 * DSH 网关设置页（@cmc/overview 网关设置分区）的主进程转发面。
 *
 * 只允许页面实际用到的精确路由与字段，其余一律返回 undefined 交回
 * main 的既有处理链（不放宽任何其他路由）：
 * - GET  /api/settings/fast            全局默认速度（只读，无全局 PUT）
 * - GET  /api/settings/approval-summary 审批摘要（只读）
 * - GET  /api/settings/remote-approval  远程自动审批状态（只读高权限项）
 * - GET  /api/settings/harness-access   Harness 公网访问状态（只读高权限项）
 * - GET  /api/settings/capacity-retry   容量自动重试状态
 * - PUT  /api/settings/capacity-retry   {enabled:boolean}
 * - GET  /api/agent-instructions?scope=global&agent=<助手>  全局指令读取
 * - PUT  /api/agent-instructions?scope=global&agent=<助手>  {content,revision}
 *
 * 高权限项（remote-approval 写、harness-access 写）刻意不在此开放：
 * 页面只读呈现，修改仍走安卓 / 本地控制台的既有管理员路径。
 * agent-instructions 只接受 scope=global，禁止 project/session 借道
 * 触碰真实会话。
 */

const AGENTS = new Set([
  'codex',
  'claude',
  'antigravity',
  'grok',
  'deepseek',
  'hermes',
  'opencode',
  'zcode',
  'pi',
  'commandcode',
]);

const READ_ONLY_GET_TARGETS = new Set([
  '/api/settings/fast',
  '/api/settings/approval-summary',
  '/api/settings/remote-approval',
  '/api/settings/harness-access',
  '/api/settings/capacity-retry',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasNoBody(body) {
  return body === undefined || body === null || (isPlainObject(body) && Object.keys(body).length === 0);
}

function exactKeys(body, keys) {
  if (!isPlainObject(body)) return false;
  const actual = Object.keys(body);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

async function handleSettings(method, target, body, gatewayRequest) {
  if (typeof gatewayRequest !== 'function') return undefined;
  if (typeof method !== 'string' || typeof target !== 'string') return undefined;
  if (!target.startsWith('/api/') || target.includes('..') || target.includes('#')) return undefined;

  const queryIndex = target.indexOf('?');
  const pathname = queryIndex === -1 ? target : target.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : target.slice(queryIndex + 1);

  if (method === 'GET' && query === '' && READ_ONLY_GET_TARGETS.has(pathname) && hasNoBody(body)) {
    return gatewayRequest('GET', target);
  }

  if (
    method === 'PUT' &&
    query === '' &&
    pathname === '/api/settings/capacity-retry' &&
    exactKeys(body, ['enabled']) &&
    typeof body.enabled === 'boolean'
  ) {
    return gatewayRequest('PUT', target, { enabled: body.enabled });
  }

  if (pathname === '/api/agent-instructions') {
    const params = new URLSearchParams(query);
    const keys = [...params.keys()];
    if (keys.length !== 2 || params.getAll('scope').length !== 1 || params.getAll('agent').length !== 1) {
      return undefined;
    }
    if (params.get('scope') !== 'global' || !AGENTS.has(params.get('agent') || '')) return undefined;
    if (method === 'GET' && hasNoBody(body)) {
      return gatewayRequest('GET', target);
    }
    if (
      method === 'PUT' &&
      exactKeys(body, ['content', 'revision']) &&
      typeof body.content === 'string' &&
      body.content.length <= 200000 &&
      typeof body.revision === 'string' &&
      /^[a-f0-9]{64}$/.test(body.revision)
    ) {
      return gatewayRequest('PUT', target, { content: body.content, revision: body.revision });
    }
    return undefined;
  }

  return undefined;
}

module.exports = handleSettings;
