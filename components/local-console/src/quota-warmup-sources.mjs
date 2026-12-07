// 额度预热：Codex 之外的服务。
//
// 和 Codex 的 QuotaWarmup 不同，这里不读官方窗口的 used_percent/reset_at
// 结构，而是复用统一额度历史里已经解析好的 windows，判断「这个窗口是不是
// 刚刚重置」——各服务怎么表达重置由各自的 quota 适配器决定，这里只消费
// 归一化后的 remainingPercent/resetsAt。
//
// 触发语义与 Codex 一致：窗口重置后、且系统空闲时，发一次最小请求把新窗口
// 打开。不发则窗口不会开始计时。
//
// 两个服务的发送方式不同：
// - OpenCode Go：直接打 zen/go 的 chat/completions，实测 1.4s。服务端要求
//   x-opencode-session，预热用一次性 UUID。
// - Antigravity：cloudcode-pa 的 generateContent 对当前账号返回 403「没有
//   有效许可」（loadCodeAssist 的 currentTier 为空、onboardUser 返回空
//   project），直连走不通，只能经官方 CLI 的 --print 非交互模式发一条。代价是
//   会在 AGY 侧留下一次会话记录，耗时约 12s。
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import {json} from './store.mjs';
import {atomicWrite} from './catalog.mjs';
import {openCodeCredentials} from './opencode-quota.mjs';

const OPENCODE_ENDPOINT = 'https://opencode.ai/zen/go/v1/chat/completions';
const OPENCODE_DEFAULT_MODEL = 'deepseek-v4.1-flash';
// AGY 的 --model 必须和 CLI 列表里的显示名完全一致（含空格和括号）。
// 预热只需要「把窗口打开」，用最低档的 Hydrogen Low 就够，别为开窗烧额度。
const AGY_DEFAULT_MODEL = 'Gemini 4 Hydrogen (Low)';
// agy.exe 报错时打印的完整模型列表；低档排在前面，方便选最便宜的。
export const AGY_MODELS = [
  'Gemini 4 Hydrogen (Low)',
  'Gemini 4 Hydrogen (Medium)',
  'Gemini 4 Hydrogen (High)',
  'Gemini 4 Hydrogen (XHigh)',
  'Gemini 4 Carbon (Low)',
  'Gemini 4 Carbon (Medium)',
  'Gemini 4 Carbon (High)',
  'Gemini 4 Neon (Low)',
  'Gemini 4 Neon (Medium)',
  'Gemini 4 Neon (High)',
  'Gemini 4 Neon (XHigh)',
  'Orchestrator (Argon)',
  'Orchestrator (Carbon)',
  'Orchestrator (Neon)',
  'Claude Sonnet 5.5 (Low)',
  'Claude Sonnet 5.5 (Medium)',
  'Claude Sonnet 5.5 (High)',
  'Claude Opus 5.5 (Low)',
  'Claude Opus 5.5 (Medium)',
  'Claude Opus 5.5 (High)',
];

const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const agyExecutable = () => process.env.AGY_BIN || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe');

/** 把统一额度历史里的窗口折成「窗口 key → 最近一次样本」。 */
export function windowState(points, sourceId) {
  const latest = new Map();
  for (const point of points) {
    if (point.sourceId !== sourceId) continue;
    const at = Date.parse(point.at);
    if (!Number.isFinite(at)) continue;
    for (const window of point.windows || []) {
      const remaining = finite(window.remainingPercent);
      if (remaining === null) continue;
      const key = String(window.poolId || window.key || window.label || window.name || 'quota');
      const previous = latest.get(key);
      if (previous && previous.at >= at) continue;
      latest.set(key, {at, key, label: String(window.label || window.name || key), remainingPercent: remaining, resetsAt: window.resetsAt || null});
    }
  }
  return latest;
}

/** 重置判定：剩余额度回升，或重置时间往后跳。两者都比绝对时间稳。 */
export function detectReset(previous, current) {
  if (!previous) return false;
  if (current.remainingPercent > previous.remainingPercent + 5) return true;
  const before = Date.parse(previous.resetsAt || '');
  const after = Date.parse(current.resetsAt || '');
  return Number.isFinite(before) && Number.isFinite(after) && after > before + 60000;
}

/** OpenCode Go：一个 HTTP 请求，不进入任何会话历史。 */
async function warmOpenCode({model, signal, credential}) {
  const response = await fetch(OPENCODE_ENDPOINT, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + credential,
      'content-type': 'application/json',
      'x-opencode-session': randomUUID(),
    },
    body: JSON.stringify({model, messages: [{role: 'user', content: 'Reply OK only.'}], max_tokens: 16, stream: false}),
    signal,
    redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Error('OpenCode 预热失败：HTTP ' + response.status);
  }
  const text = await response.text();
  if (text.length > 65536) throw Error('OpenCode 预热响应过大');
}

/** AGY：官方 CLI 的 print 模式。会留下一次会话记录，这是 CLI 的行为。 */
function warmAgy({model, signal}) {
  const executable = agyExecutable();
  if (!fs.existsSync(executable)) return Promise.reject(Error('未找到 AGY CLI：' + executable));
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['--print', 'Reply OK only.', '--model', model], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {...process.env, NO_COLOR: '1'},
    });
    let stdout = '', stderr = '', settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      error ? reject(error) : resolve();
    };
    const onAbort = () => {
      child.kill();
      finish(Error('AGY 预热已取消'));
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(Error('AGY 预热超时'));
    }, 60000);
    timer.unref?.();
    signal?.addEventListener?.('abort', onAbort, {once: true});
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.length > 65536) {
        child.kill();
        finish(Error('AGY 预热响应过大'));
      }
    });
    // CLI 的诊断输出可能带内部路径，只留前 400 字用于判断失败原因。
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 65536) stderr = stderr.slice(0, 65536);
    });
    child.on('error', (error) => finish(Error('无法启动 AGY CLI：' + error.message)));
    child.on('close', (code) => {
      if (code === 0) return finish();
      const detail = stderr.trim().slice(0, 400) || stdout.trim().slice(0, 400);
      finish(Error('AGY 预热失败（退出码 ' + code + '）' + (detail ? '：' + detail : '')));
    });
  });
}

/**
 * 单服务预热状态机。两个服务共用同一套「观察 → 判定重置 → 空闲 → 发送」流程，
 * 只有发送实现和默认模型不同。
 */
export class SourceWarmup {
  constructor({sourceId, directory, history, idle, send, defaultModel, models = [], now = () => Date.now(), intervalMs = 60000}) {
    this.sourceId = sourceId;
    this.history = history;
    this.idle = idle || (async () => true);
    this.send = send;
    this.defaultModel = defaultModel;
    this.models = models;
    this.now = now;
    this.intervalMs = intervalMs;
    this.file = path.join(directory, `quota-warmup-${sourceId}.json`);
    this.data = json(this.file, {enabled: false, model: '', attempt: null, observed: {}});
    this.timer = null;
    this.closed = false;
    this.running = null;
    this.lastError = null;
    if (this.data.attempt?.state === 'sending') this.data.attempt.state = 'uncertain';
  }

  save() {
    atomicWrite(this.file, this.data);
  }

  /** @param {{enabled?:boolean, model?:string}} input */
  configure(input = {}) {
    if (typeof input.enabled !== 'boolean' && input.model === undefined) throw Error('没有可保存的预热设置');
    if (typeof input.enabled === 'boolean') this.data.enabled = input.enabled;
    if (input.model !== undefined) {
      const model = String(input.model || '').trim();
      if (model.length > 256 || /[\r\n\0]/.test(model)) throw Error('暖机模型无效');
      this.data.model = model;
    }
    this.save();
    this.reschedule();
    return this.state();
  }

  state() {
    return {
      sourceId: this.sourceId,
      enabled: this.data.enabled === true,
      model: this.data.model || '',
      defaultModel: this.defaultModel,
      models: this.models,
      status: this.data.enabled ? this.data.attempt?.state || 'waiting' : 'disabled',
      lastAttempt: this.data.attempt || null,
      error: this.lastError || null,
    };
  }

  start() {
    if (!this.closed && !this.timer) this.schedule(this.sourceId === 'agy' ? 40000 : 15000);
  }

  schedule(delay) {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick().finally(() => this.schedule(this.intervalMs));
    }, delay);
    this.timer.unref?.();
  }

  reschedule() {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.schedule(3000);
  }

  async tick() {
    if (this.running) return this.running;
    if (this.closed || !this.data.enabled) return;
    this.running = this.check().catch((error) => {
      this.lastError = error.message;
    }).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async check() {
    let points;
    try {
      points = (await this.history.history({source: this.sourceId, days: 1})).points || [];
    } catch (error) {
      this.lastError = error.message;
      return;
    }
    const current = windowState(points, this.sourceId);
    if (!current.size) return; // 没读到窗口就不判断，避免把「读取失败」当成额度消失
    const previous = this.data.observed || {};
    const resets = [];
    for (const [key, value] of current) {
      if (detectReset(previous[key], value)) resets.push(value);
    }
    this.data.observed = Object.fromEntries([...current.entries()].map(([key, value]) => [key, {remainingPercent: value.remainingPercent, resetsAt: value.resetsAt, at: value.at}]));
    this.save();
    if (!resets.length) return;
    if (!(await this.idle())) return;
    const model = this.data.model || this.defaultModel;
    this.data.attempt = {state: 'sending', at: this.now(), windows: resets.map((item) => item.key), model};
    this.save();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.sourceId === 'agy' ? 70000 : 45000);
    timeout.unref?.();
    try {
      await this.send({model, signal: controller.signal});
      this.data.attempt = {...this.data.attempt, state: 'complete', completedAt: this.now()};
      this.lastError = null;
    } catch (error) {
      this.data.attempt = {...this.data.attempt, state: 'uncertain', error: error.message};
      this.lastError = error.message;
    } finally {
      clearTimeout(timeout);
      this.save();
    }
  }

  stop() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}

/** 建立两个服务的预热实例。history 需要提供 history({source,days})。 */
export function createSourceWarmups({directory, history, idle}) {
  const opencode = new SourceWarmup({
    sourceId: 'opencode',
    directory,
    history,
    idle,
    defaultModel: OPENCODE_DEFAULT_MODEL,
    send: async ({model, signal}) => {
      const credential = (await openCodeCredentials())?.key;
      if (!credential) throw Error('没有可用的 OpenCode 登录凭据');
      await warmOpenCode({model, signal, credential});
    },
  });
  const agy = new SourceWarmup({
    sourceId: 'agy',
    directory,
    history,
    idle,
    defaultModel: AGY_DEFAULT_MODEL,
    models: AGY_MODELS,
    send: warmAgy,
  });
  return {opencode, agy};
}
