import crypto from 'node:crypto';

/**
 * 脱敏与安全截断工具：所有进入 audit.sqlite、Markdown 报告与 L2 证据包的文本均需经过此处。
 * 只做确定性正则/结构化剥离，不采集凭据原文，不保留隐藏推理内容。
 */

const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g;
const KNOWN_TOKEN_RE =
  /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,})\b/g;
const KV_SECRET_RE =
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret|authorization|cookie|set-cookie|device[_-]?token|session[_-]?token|x-api-key)\s*["']?\s*[:=]\s*["']?)([^\s"'`,;&\}]{4,})/gi;
const URL_SECRET_PARAM_RE =
  /([?&](?:token|access_token|api_key|apikey|key|secret|password|sig|signature|auth)=)([^&#\s]+)/gi;
const WIN_USER_HOME_RE = /([A-Za-z]:[\\/]+Users[\\/]+)([^\\/\s"']+)/gi;
const POSIX_USER_HOME_RE = /(\/(?:home|Users)\/)([^/\s"']+)/g;

/** 显式禁止读取的凭据/认证表（按表名小写匹配） */
export const FORBIDDEN_CREDENTIAL_TABLES = new Set([
  'devices',
  'device_certificates',
  'pairings',
  'upload_drafts',
  'channel_private',
  'channel_accounts',
  'peer_proofs',
  'peer_proofs_multi',
]);

/** 判定对象字段名是否为隐藏推理字段 */
export function isHiddenReasoningField(name) {
  const k = String(name || '').toLowerCase();
  return (
    k === 'reasoning' ||
    k === 'reasoningcontent' ||
    k === 'reasoning_content' ||
    k === 'thinking' ||
    k === 'thinkingcontent' ||
    k === 'thinking_content' ||
    k === 'hiddenreasoning' ||
    k === 'hidden_reasoning'
  );
}

/** 对字符串执行凭据与个人路径脱敏 */
export function redactText(input, maxLen = 360) {
  if (input === null || input === undefined) return '';
  let text = typeof input === 'string' ? input : JSON.stringify(input);
  if (!text) return '';
  text = text
    .replace(PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]')
    .replace(BEARER_RE, '$1 [REDACTED_AUTH]')
    .replace(JWT_RE, '[REDACTED_JWT]')
    .replace(KNOWN_TOKEN_RE, '[REDACTED_TOKEN]')
    .replace(KV_SECRET_RE, '$1[REDACTED]')
    .replace(URL_SECRET_PARAM_RE, '$1[REDACTED]')
    .replace(WIN_USER_HOME_RE, '$1<USER>')
    .replace(POSIX_USER_HOME_RE, '$1<USER>');
  // 折叠连续换行以便摘要和表格展示稳定
  text = text.replace(/\r?\n/g, '\\n').trim();
  if (maxLen > 0 && text.length > maxLen) {
    return text.slice(0, maxLen) + `…[truncated:${text.length}]`;
  }
  return text;
}

/** 递归脱敏任意 JSON 值，并剥离隐藏推理正文与疑似敏感键的值 */
export function redactValue(value, depth = 0) {
  if (depth > 5) return '[MAX_DEPTH]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value, 320);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 25).map((item) => redactValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (isHiddenReasoningField(k)) {
        out[k] = '[REDACTED_HIDDEN_REASONING]';
        continue;
      }
      if (/(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|credential|private[_-]?key)/i.test(k) && !/(?:tokenBase|tokens|inputTokens|outputTokens|cachedInputTokens|cachedTokens|tokenCount|tokenLimit|tokenUsage|totalTokens)/i.test(k)) {
        out[k] = '[REDACTED_SECRET]';
        continue;
      }
      out[k] = redactValue(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

/** 计算稳定 SHA-256 前缀哈希 */
export function stableHash(parts, length = 24) {
  const h = crypto.createHash('sha256');
  for (const part of parts) {
    h.update(String(part ?? ''));
    h.update('\u0000');
  }
  return h.digest('hex').slice(0, length);
}

/** 规范化文件路径用于比较（POSIX 分隔符 + Windows 小写化） */
export function normalizePath(p) {
  if (!p || typeof p !== 'string') return '';
  let s = p.trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/');
  s = s.replace(/\/+/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  if (/^[A-Za-z]:\//.test(s)) s = s.toLowerCase();
  return s;
}

/** 检测路径是否位于某根路径之内 */
export function isPathWithin(target, root) {
  const t = normalizePath(target);
  const r = normalizePath(root);
  if (!t || !r) return false;
  if (t === r) return true;
  return t.startsWith(r + '/');
}

/** 仅用于展示脱敏后的路径 */
export function redactPath(p) {
  if (!p || typeof p !== 'string') return '';
  return redactText(p.replace(/\\/g, '/'), 220);
}
