// Pi provider/model management for the local console (port 25819).
//
// Pi keeps its providers in ~/.pi/agent/models.json and reads that file at
// process start. This module is the console's writer for it, mirroring what the
// gateway does on its own port: same validation, same atomic write, same
// credential-reference convention so a key never lands in the file.
//
// `compat` is not optional in practice. An OpenAI-compatible endpoint that is
// not fully standard accepts the request and then answers with nothing when
// these wire quirks are missing, which is far harder to diagnose than an error.

import fs from 'node:fs/promises';
import {readFileSync, statSync} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';

const API_PROTOCOLS = new Set([
  'openai-completions', 'openai-responses', 'azure-openai-responses', 'openai-codex-responses',
  'anthropic-messages', 'google-generative-ai', 'google-vertex', 'mistral-conversations',
  'bedrock-converse-stream', 'pi-messages',
]);

const COMPAT_PRESETS = [
  {
    match: /chat\.ecnu\.edu\.cn/i,
    label: 'ECNU（DeepSeek 风格）',
    compat: { supportsDeveloperRole: false, maxTokensField: 'max_tokens', thinkingFormat: 'deepseek' },
  },
  {
    match: /api\.deepseek\.com/i,
    label: 'DeepSeek 官方',
    compat: { supportsDeveloperRole: false, maxTokensField: 'max_tokens', thinkingFormat: 'deepseek' },
  },
];

function piHome() { return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'); }
function configFile() { return path.join(piHome(), 'models.json'); }

/**
 * Base URL and device token of the running gateway.
 *
 * This console is not the gateway: Pi's RPC pool lives there, so anything that
 * needs the live catalog has to go through it. Read the same server.json the
 * gateway writes rather than keeping a second copy of the address.
 */
function gatewayConnection() {
  const file = path.join(
    process.env.CODEX_MOBILE_CONTROL_HOME || path.join(os.homedir(), '.codex-mobile-control'),
    'server.json',
  );
  let config;
  try {
    config = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw Error('未找到网关配置，请先在电脑上启动控制台');
  }
  const port = Number(config?.port);
  const token = String(config?.token ?? '');
  if (!Number.isFinite(port) || port <= 0 || !token) throw Error('网关配置缺少端口或令牌');
  // The gateway serves HTTPS with its own certificate; plain fetch would fail
  // the handshake, so the caller needs the CA and the scheme, not just a host.
  const secure = Boolean(config?.https?.enabled);
  return {
    base: `${secure ? 'https' : 'http'}://127.0.0.1:${port}`,
    token,
    secure,
    caPath: secure ? String(config?.https?.certPath ?? '') : '',
  };
}

/**
 * The gateway's plain business errors are written for the user ("OpenAI 授权未完成：…"),
 * so a single bounded line is forwarded; anything else (stacks, zod issue
 * dumps, oversized bodies) collapses to a generic line. The raw body and
 * any credential in it never reach the browser.
 */
function gatewayFailure(status, raw) {
  let message = '';
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.error === 'string') message = parsed.error.trim();
  } catch { /* not JSON: generic line below */ }
  if (!message || message === 'bad_request' || message.length > 300 || /[\r\n\0]/.test(message)) {
    message = `网关请求失败（HTTP ${status}）`;
  }
  const error = Error(message);
  error.statusCode = status >= 400 && status < 500 ? status : 502;
  return error;
}

/** One JSON call to the gateway, authenticated with the server.json token. */
function gatewayRequestJson(method, pathname, body, timeoutMs) {
  const {base, token, secure, caPath} = gatewayConnection();
  return new Promise((resolve, reject) => {
    let ca;
    if (secure) {
      try {
        ca = readFileSync(caPath);
      } catch {
        reject(Error('网关证书不可读，请重新启动电脑控制台'));
        return;
      }
    }
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = (secure ? https : http).request(
      `${base}${pathname}`,
      {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(payload ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(payload)} : {}),
        },
        ...(ca ? {ca, servername: 'localhost'} : {}),
        timeout: timeoutMs,
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (part) => {
          text += part;
          if (text.length > 2 * 1024 * 1024) request.destroy(Error('网关返回内容过大'));
        });
        response.on('end', () => {
          if (response.statusCode !== 200) {
            reject(gatewayFailure(response.statusCode ?? 502, text));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(Error('网关返回了无法识别的内容'));
          }
        });
      },
    );
    request.on('error', (error) => reject(error.message === '网关返回内容过大' ? error : Error('无法连接网关，请确认电脑控制台正在运行')));
    request.on('timeout', () => request.destroy(Error('网关读取超时')));
    if (payload) request.write(payload);
    request.end();
  });
}

/** GET a gateway route, accepting the gateway's own certificate. */
function gatewayGetJson(pathname, timeoutMs) {
  return gatewayRequestJson('GET', pathname, undefined, timeoutMs);
}

// Pi's models.json references credentials by variable name ($ECNU_API_KEY); the
// values live in the store DSH already owns. Resolve through DSH's own provider
// rather than parsing .credentials.yaml here.
let credentialContextPromise;
async function credentialContext() {
  credentialContextPromise ??= (async () => {
    const home = process.env.DSH_HOME
      ? path.resolve(process.env.DSH_HOME.replace(/^~(?=[\\/]|$)/, os.homedir()))
      : path.join(os.homedir(), '.dsh');
    // The credential packages live beside the DSH CLI, not in DSH_HOME. Locate
    // them the same way the gateway's piEcnuEnvironment does: read the launcher
    // script and take the lib/bin.js it points at.
    const wrapper = process.env.CODEX_MOBILE_CONTROL_DEEPSEEK_BIN
      || path.join(os.homedir(), '.codex', 'tools', 'harnesses', 'dsh.cmd');
    const source = await fs.readFile(wrapper, 'utf8');
    const entry = source.match(/"([^"\r\n]+[\\/]lib[\\/]bin\.js)"/i)?.[1];
    if (!entry) throw Error('无法定位 DeepSeek 凭据组件');
    const require = createRequire(path.join(path.dirname(path.dirname(entry)), 'package.json'));
    const load = (name) => import(pathToFileURL(require.resolve(name)).href);
    const [{Context}, {LocalCredentialProvider}, {createLaunchEnvironmentSnapshot}] = await Promise.all([
      load('@deepseek-ai/cordis'),
      load('@deepseek-ai/dsh-credentials-local'),
      load('@deepseek-ai/dsh-launch-environment'),
    ]);
    let userEnv = {};
    try {
      const {parseEnv} = await import('node:util');
      userEnv = parseEnv(await fs.readFile(path.join(home, '.env'), 'utf8'));
    } catch { /* no user env file */ }
    const context = new Context();
    context.provide('launchEnvironment', createLaunchEnvironmentSnapshot([
      {source: 'process', values: process.env},
      {source: 'user-env', values: userEnv},
    ]));
    await context.plugin(LocalCredentialProvider, {dshHome: home, watch: false}).await();
    return context;
  })();
  return credentialContextPromise;
}

async function resolveCredential(reference) {
  try {
    const context = await credentialContext();
    const value = (await context.credentials.resolve(reference))?.value;
    return typeof value === 'string' && value.trim() ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Load the credential provider ahead of the first probe.
 *
 * Building the DSH context pulls in several packages and takes tens of seconds
 * on a cold process — long enough that the first "获取可用模型" click timed out
 * before it finished. Starting it at boot moves that cost off the click.
 */
export function warmPiCredentials() {
  void credentialContext().catch(() => undefined);
}

function assertProviderId(id) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) throw Error('供应商标识只能包含字母、数字、点、下划线和短横线，且不能为空');
  return id;
}

function credentialVar(id) { return `PI_${id.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}_API_KEY`; }

async function readConfig() {
  try {
    const parsed = JSON.parse(await fs.readFile(configFile(), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('Pi 模型配置格式无效');
    parsed.providers = parsed.providers && typeof parsed.providers === 'object' ? parsed.providers : {};
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') return { providers: {} };
    throw error;
  }
}

// Pi reads this file at process start; a half-written config would break every
// Pi conversation until it was fixed, so write beside it and rename.
async function writeConfig(config) {
  const file = configFile();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(config, null, 2) + '\n', 'utf8');
  await fs.rename(temp, file);
}

export function compatPreset(baseUrl) {
  const preset = COMPAT_PRESETS.find((item) => item.match.test(baseUrl));
  return preset ? { label: preset.label, compat: preset.compat } : undefined;
}

function normalizeModel(model) {
  const id = String(model?.id ?? '').trim();
  if (!id) throw Error('模型 id 不能为空');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(id)) throw Error(`模型 id 含不支持的字符：${id}`);
  const contextWindow = Number(model.contextWindow);
  const maxTokens = Number(model.maxTokens);
  const thinkingLevelMap = model.thinkingLevelMap && typeof model.thinkingLevelMap === 'object'
    ? Object.fromEntries(Object.entries(model.thinkingLevelMap).filter(([, value]) => value === null || typeof value === 'string'))
    : undefined;
  return {
    id,
    name: String(model.name ?? '').trim() || id,
    ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow: Math.floor(contextWindow) } : {}),
    ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { maxTokens: Math.floor(maxTokens) } : {}),
    reasoning: model.reasoning === true,
    input: Array.isArray(model.input) && model.input.length
      ? model.input.filter((value) => value === 'text' || value === 'image')
      : ['text'],
    ...(thinkingLevelMap && Object.keys(thinkingLevelMap).length ? { thinkingLevelMap } : {}),
  };
}

function toProviderEntry(input, previous, id) {
  const baseUrl = String(input.baseUrl ?? '').trim();
  if (!/^https?:\/\//i.test(baseUrl)) throw Error('接口地址必须以 http:// 或 https:// 开头');
  const api = String(input.api ?? '').trim();
  if (!API_PROTOCOLS.has(api)) throw Error(`不支持的接口协议：${api}`);
  // Common-field editors do not submit Pi's native thinking-level mapping.
  const models = (input.models ?? []).map(model => normalizeModel({ ...previous?.models?.find(entry => entry.id === model.id), ...model }));
  if (!models.length) throw Error('至少需要一个模型');
  const apiKey = typeof input.apiKey === 'string' && input.apiKey.trim()
    ? input.apiKey.trim()
    : previous?.apiKey ?? `$${credentialVar(id)}`;
  const compat = input.compat && typeof input.compat === 'object' && Object.keys(input.compat).length
    ? input.compat
    : previous?.compat ?? compatPreset(baseUrl)?.compat;
  return {
    ...(previous ?? {}),
    ...(String(input.name ?? '').trim() ? { name: String(input.name).trim() } : {}),
    baseUrl,
    api,
    apiKey,
    ...(compat ? { compat } : {}),
    models,
  };
}

function providerView(id, provider) {
  const apiKey = typeof provider?.apiKey === 'string' ? provider.apiKey : '';
  const ref = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(apiKey)?.[1];
  return {
    id,
    name: String(provider?.name ?? id),
    baseUrl: String(provider?.baseUrl ?? ''),
    api: String(provider?.api ?? ''),
    usesCredential: Boolean(ref),
    ...(ref ? { credentialRef: ref } : {}),
    ...(provider?.compat && typeof provider.compat === 'object' ? { compat: provider.compat } : {}),
    models: (Array.isArray(provider?.models) ? provider.models : []).map((model) => ({
      id: String(model?.id ?? ''),
      name: String(model?.name ?? model?.id ?? ''),
      ...(Number.isFinite(model?.contextWindow) ? { contextWindow: model.contextWindow } : {}),
      ...(Number.isFinite(model?.maxTokens) ? { maxTokens: model.maxTokens } : {}),
      reasoning: model?.reasoning === true,
      input: Array.isArray(model?.input) ? model.input : ['text'],
      ...(model?.thinkingLevelMap && typeof model.thinkingLevelMap === 'object' ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
    })),
  };
}

const BUILTIN_FREE_CACHE_TTL_MS = 60_000;
const BUILTIN_FREE_GATEWAY_TIMEOUT_MS = 2500;
let builtinFreeCache = null;
let builtinFreePending = null;
let builtinFreeVersion = 0;

function invalidateBuiltinFreeCache() {
  builtinFreeVersion++;
  builtinFreeCache = null;
  builtinFreePending = null;
}

function configStamp() {
  try {
    const stat = statSync(configFile());
    return `${stat.size}:${stat.mtimeMs}`;
  } catch (error) {
    return error.code === 'ENOENT' ? 'missing' : `error:${error.code}`;
  }
}

function freeModelView(providerId, model) {
  const id = String(model?.id ?? '');
  return {
    id,
    name: String(model?.name || id),
    provider: String(providerId),
    ...(Number.isFinite(model?.contextWindow) ? {contextWindow: model.contextWindow} : {}),
    reasoning: model?.reasoning === true,
    input: Array.isArray(model?.input) && model.input.includes('image') ? ['text', 'image'] : ['text'],
  };
}

async function loadBuiltinFreeModels() {
  const providers = await piProviders.list();
  const declared = providers.flatMap((provider) => provider.models
    .filter((model) => /-free$/i.test(String(model?.id ?? '')))
    .map((model) => freeModelView(provider.id, model)));
  if (declared.length) return {models: declared, message: `已找到 ${declared.length} 个 Pi 内置免费模型`};
  // Older gateways still mark built-in free entries on the bounded catalog.
  // Never request a full refresh here: it waits for Pi's native directory worker.
  const body = await gatewayGetJson('/api/models?agents=all&partial=1', BUILTIN_FREE_GATEWAY_TIMEOUT_MS);
  const models = (Array.isArray(body?.models) ? body.models : [])
    .filter((model) => String(model?.model ?? '').startsWith('pi::') && model?.free === true)
    .map((model) => {
      const rest = String(model.model).slice('pi::'.length);
      const slash = rest.indexOf('/');
      return freeModelView(slash > 0 ? rest.slice(0, slash) : '', {
        id: slash > 0 ? rest.slice(slash + 1) : rest,
        name: String(model.shortName ?? model.displayName ?? rest),
        contextWindow: model.contextWindow,
        reasoning: Array.isArray(model.supportedReasoningEfforts) && model.supportedReasoningEfforts.length > 0,
        input: Array.isArray(model.input) ? model.input : [],
      });
    });
  if (!models.length) throw Error('网关没有返回 Pi 免费模型');
  return {models, message: `已找到 ${models.length} 个 Pi 内置免费模型`};
}

export const piProviders = {
  async list() {
    const config = await readConfig();
    return Object.entries(config.providers).map(([id, provider]) => providerView(id, provider));
  },

  async save(id, input) {
    assertProviderId(id);
    const config = await readConfig();
    config.providers[id] = toProviderEntry(input, config.providers[id], id);
    await writeConfig(config);
    invalidateBuiltinFreeCache();
    return this.list();
  },

  async remove(id) {
    assertProviderId(id);
    const config = await readConfig();
    if (!config.providers[id]) throw Error('供应商不存在');
    delete config.providers[id];
    await writeConfig(config);
    invalidateBuiltinFreeCache();
    return this.list();
  },

  credentialVar,
  preset: compatPreset,
  /** Absolute path of the file this module owns, for the UI to show. */
  file: configFile,

  /**
   * Pi's zero-cost built-in models, ready to copy into a provider catalog.
   *
   * Pi ships provider catalogs of its own (opencode, opencode-go) and several of
   * those entries are free: they need no key and no local configuration. They
   * cannot simply be "used" from this console — Pi resolves them internally — but
   * copying the entry into models.json makes one selectable here too. Declared
   * `-free` entries are read locally; only an empty local catalog asks the
   * gateway's bounded partial catalog for built-in free flags.
   *
   * @returns {Promise<{models:{id:string,name:string,provider:string,contextWindow?:number,reasoning:boolean,input:string[]}[], message:string}>}
   */
  async builtinFreeModels() {
    const stamp = configStamp();
    if (builtinFreeCache && builtinFreeCache.stamp === stamp && Date.now() - builtinFreeCache.at < BUILTIN_FREE_CACHE_TTL_MS) {
      return structuredClone(builtinFreeCache.value);
    }
    const version = builtinFreeVersion;
    if (builtinFreePending && builtinFreePending.version === version && builtinFreePending.stamp === stamp) {
      return structuredClone(await builtinFreePending.promise);
    }
    const promise = (async () => {
      const value = await loadBuiltinFreeModels();
      if (builtinFreeVersion === version && stamp === configStamp()) {
        builtinFreeCache = {at: Date.now(), stamp, value};
      }
      return value;
    })();
    const entry = {version, stamp, promise};
    builtinFreePending = entry;
    const settle = () => { if (builtinFreePending === entry) builtinFreePending = null; };
    promise.then(settle, settle);
    return structuredClone(await promise);
  },

  /**
   * Ask an endpoint what models it serves.
   *
   * Pi's own catalog only reports models already declared in models.json, so a
   * provider being added has nothing to pick from until it is saved. Read the
   * endpoint's model list the way the DeepSeek account editor does, using a key
   * typed but not yet stored when one is supplied.
   *
   * @param {{baseUrl:string, apiKey?:string, providerId?:string}} input
   * @returns {Promise<{models:string[], message:string}>}
   */
  async probeModels(input) {
    const baseUrl = String(input?.baseUrl ?? '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(baseUrl)) throw Error('接口地址必须以 http:// 或 https:// 开头');
    // A key typed into the form wins; otherwise resolve the stored reference for
    // an existing provider so "获取可用模型" works without retyping it.
    let key = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    if (!key && input.providerId) {
      const config = await readConfig();
      const ref = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(String(config.providers?.[input.providerId]?.apiKey ?? ''))?.[1];
      if (ref) key = (await resolveCredential(ref)) ?? '';
    }
    const url = `${baseUrl.endsWith('/v1') ? baseUrl : `${baseUrl}/v1`}/models`;
    const headers = {'content-type': 'application/json'};
    if (key) headers.authorization = `Bearer ${key}`;
    let response;
    try {
      response = await fetch(url, {method: 'GET', headers, signal: AbortSignal.timeout(20000), redirect: 'error'});
    } catch {
      throw Error('无法连接服务，请检查地址和网络');
    }
    if (!response.ok) {
      throw Error(response.status === 401 || response.status === 403
        ? '服务拒绝认证，请检查 API Key'
        : `服务检查失败（HTTP ${response.status}）`);
    }
    let body;
    try { body = await response.json(); } catch { throw Error('服务未返回可识别的响应'); }
    const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : null;
    if (!rows) throw Error('服务未返回可识别的模型目录');
    // An endpoint's /v1/models also lists embedding, rerank, TTS and image
    // models. Those cannot hold a chat turn, so offering them in the chat
    // provider's catalog would only produce a provider that fails on use.
    const NON_CHAT = /(?:^|[-_/])(embed|embedding|rerank|tts|asr|whisper|speech|audio|image|vision-ocr|ocr|moderation|music|video)(?:$|[-_/])/i;
    const models = [...new Set(rows
      .map((item) => (typeof item === 'string' ? item : item?.id ?? item?.name))
      .filter((id) => typeof id === 'string' && id && id.length <= 256 && !id.includes('\n') && !id.includes('\r') && !id.includes('\0') && (!key || !id.includes(key)))
      .filter((id) => !NON_CHAT.test(id)))]
      .slice(0, 500);
    if (!models.length) throw Error('服务未返回可用模型');
    const skipped = rows.length - models.length;
    return {models, message: `已获取 ${models.length} 个模型` + (skipped > 0 ? `（已过滤 ${skipped} 个非对话模型）` : '')};
  },
};

// --- ChatGPT authorization (Pi `openai` provider) ---------------------------
//
// The OAuth flow itself lives in the gateway (Pi binds a fixed loopback
// callback port there); this console only forwards, with the server.json
// token, so the page on this port offers the same sign-in as the gateway's
// own console. Results are whitelisted to the gateway contract fields
// (status / authorizationUrl / instructions / models): a token-shaped field
// added upstream would stop here instead of reaching the browser.

export const PI_OPENAI_LOCAL_ONLY_MESSAGE = 'ChatGPT 授权仅限本机访问，请在电脑上打开 25818 登录';

/** True only for a socket peer on this machine: 127.0.0.1, ::1, or the IPv4-mapped form. */
export function isLoopbackRemoteAddress(address) {
  const value = String(address ?? '').split('%')[0].trim().toLowerCase().replace(/^::ffff:/, '');
  return value === '127.0.0.1' || value === '::1';
}

function pickPiOpenAIResult(value) {
  const result = {};
  if (!value || typeof value !== 'object') return result;
  if ('status' in value) result.status = value.status;
  if (typeof value.authorizationUrl === 'string') result.authorizationUrl = value.authorizationUrl;
  if (typeof value.instructions === 'string') result.instructions = value.instructions;
  if (Array.isArray(value.models)) result.models = value.models;
  return result;
}

export const piOpenAI = {
  async status() {
    return pickPiOpenAIResult(await gatewayRequestJson('GET', '/api/pi/openai/status', undefined, 30000));
  },

  async signIn(body) {
    const payload = {};
    if (typeof body?.agentName === 'string' && body.agentName.trim()) payload.agentName = body.agentName.trim().slice(0, 60);
    return pickPiOpenAIResult(await gatewayRequestJson('POST', '/api/pi/openai/sign-in', payload, 30000));
  },

  async submitCallback(url) {
    const value = String(url ?? '').trim();
    if (!value || value.length > 8000) throw Error('请粘贴浏览器最终的跳转地址');
    return pickPiOpenAIResult(await gatewayRequestJson('POST', '/api/pi/openai/sign-in/callback', {url: value}, 120000));
  },

  async cancel() {
    return pickPiOpenAIResult(await gatewayRequestJson('POST', '/api/pi/openai/sign-in/cancel', {}, 30000));
  },

  async refreshModels() {
    return pickPiOpenAIResult(await gatewayRequestJson('POST', '/api/pi/openai/models/refresh', {}, 180000));
  },

  async signOut() {
    return pickPiOpenAIResult(await gatewayRequestJson('POST', '/api/pi/openai/sign-out', {}, 30000));
  },
};

/**
 * Route one `/api/pi/openai/*` call: loopback peers only, forwarded to the
 * gateway route of the same name. Unknown method/path pairs under the prefix
 * are a 404; the loopback refusal is a 403 carrying the local-only message.
 *
 * @param {{method:string, pathname:string, remoteAddress?:string, body?:unknown}} request
 */
export async function handlePiOpenAIRequest({method, pathname, remoteAddress, body}) {
  if (!isLoopbackRemoteAddress(remoteAddress)) {
    throw Object.assign(Error(PI_OPENAI_LOCAL_ONLY_MESSAGE), {statusCode: 403});
  }
  if (method === 'GET' && pathname === '/api/pi/openai/status') return piOpenAI.status();
  if (method === 'POST') {
    if (pathname === '/api/pi/openai/sign-in') return piOpenAI.signIn(body);
    if (pathname === '/api/pi/openai/sign-in/callback') return piOpenAI.submitCallback(body?.url);
    if (pathname === '/api/pi/openai/sign-in/cancel') return piOpenAI.cancel();
    if (pathname === '/api/pi/openai/models/refresh') return piOpenAI.refreshModels();
    if (pathname === '/api/pi/openai/sign-out') return piOpenAI.signOut();
  }
  throw Object.assign(Error('未找到 ChatGPT 授权接口'), {statusCode: 404});
}
