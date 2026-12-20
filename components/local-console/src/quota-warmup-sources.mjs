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
import {ecnuProvider} from './ecnu-quota.mjs';
import {openCodeCredentials} from './opencode-quota.mjs';
import {fiveHourSchedule as normalizeFiveHourSchedule, fiveHourSlots, recordFiveHourSlot} from './quota-warmup-schedule.mjs';

async function warmEcnu({model, signal}) {
  const provider = ecnuProvider();
  if (!provider || !provider.origin.startsWith('https://')) throw Error('未配置 ECNU API');
  const response = await fetch(provider.origin + '/open/api/anthropic/v1/messages', {
    method: 'POST', signal, redirect: 'error',
    headers: {authorization: 'Bearer ' + provider.key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json'},
    body: JSON.stringify({model, messages: [{role: 'user', content: 'OK'}], max_tokens: 1, stream: false}),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Error('ECNU 预热失败，HTTP ' + response.status);
  }
  if ((await response.json()).type !== 'message') throw Error('ECNU 未返回有效的消息');
}

const OPENCODE_ENDPOINT = 'https://opencode.ai/zen/go/v1/chat/completions';
const OPENCODE_DEFAULT_MODEL = 'deepseek-v4.1-flash';
// AGY 的 --model 必须和 CLI 列表里的显示名完全一致（含空格和括号）。
// 预热只需要「把窗口打开」，用最低档的 Helium Low 就够，别为开窗烧额度。
const AGY_DEFAULT_MODEL = 'Gemini Helium (Low)';
// agy.exe 报错时打印的完整模型列表；低档排在前面，方便选最便宜的。
export const AGY_MODELS = [
  'Gemini Helium (Low)',
  'Gemini Helium (Medium)',
  'Gemini Helium (High)',
  'Gemini Helium (XHigh)',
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

/** 把统一额度历史里的窗口折成「窗口 key → 最近一次样本」。accountId 给定时只看该账号的点，避免把别账号的重置归到当前账号。 */
export function windowState(points, sourceId, accountId = null) {
  const latest = new Map();
  for (const point of points) {
    if (point.sourceId !== sourceId) continue;
    if (accountId != null && point.accountId !== accountId) continue;
    // AGY 失败读数（unavailable 映射为 stale）不参与判定，避免旧窗口值冒充重置。
    if (sourceId === 'agy' && (point.status === 'unavailable' || point.status === 'stale')) continue;
    const at = Date.parse(point.at);
    if (!Number.isFinite(at)) continue;
    for (const window of point.windows || []) {
      const remaining = finite(window.remainingPercent);
      if (remaining === null) continue;
      // AGY 历史窗口的 key 是 `poolId:window`，唯一区分同池 5h/7d 桶；其余来源保持 poolId 优先的旧键。
      const key = String(sourceId === 'agy' ? (window.key || window.poolId || window.label || window.name || 'quota') : (window.poolId || window.key || window.label || window.name || 'quota'));
      const previous = latest.get(key);
      if (previous && previous.at >= at) continue;
      latest.set(key, {at, key, label: String(window.label || window.name || key), remainingPercent: remaining, resetsAt: window.resetsAt || null, window: window.window || null, poolId: window.poolId || null, group: window.group || null, durationMins: finite(window.durationMins)});
    }
  }
  return latest;
}

/** AGY Gemini 窗口分类：只有 Gemini 池的 5h/weekly 桶参与双窗口开关与定时，3P 桶不冒充。 */
function agyWindowKind(value) {
  const poolText = [value.poolId, value.group, value.label].filter(Boolean).join(' ');
  if (!/gemini/i.test(poolText)) return null;
  // 真实历史形状只有 key/poolId/label：key 的 `池:窗口` 后缀最权威。
  const keyText = String(value.key || '');
  const suffix = keyText.includes(':') ? keyText.slice(keyText.lastIndexOf(':') + 1) : '';
  if (suffix === 'weekly' || suffix === '7d') return 'weekly';
  if (suffix === '5h') return 'fiveHour';
  const token = [value.window, value.poolId, value.key, value.label].filter(Boolean).join(' ').toLowerCase();
  if (value.durationMins === 10080 || /(^|[^a-z])weekly([^a-z]|$)|(^|[^a-z])7d([^a-z0-9]|$)/.test(token)) return 'weekly';
  if (value.durationMins === 300 || /(^|[^a-z])5h([^a-z0-9]|$)|fivehour/.test(token)) return 'fiveHour';
  return null;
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
  constructor({sourceId, directory, history, idle, send, defaultModel, models = [], now = () => Date.now(), intervalMs = 60000, timedWindows = false, accountId = null}) {
    this.sourceId = sourceId;
    this.history = history;
    this.idle = idle || (async () => true);
    this.send = send;
    // AGY 双窗口（5h 定时 + 7d 重置）专用；OpenCode 不启用，保持原重置逻辑。
    this.timedWindows = timedWindows === true;
    this.accountId = accountId;
    this.defaultModel = defaultModel;
    this.models = models;
    this.now = now;
    this.intervalMs = intervalMs;
    this.file = path.join(directory, `quota-warmup-${sourceId}.json`);
    this.data = json(this.file, {enabled: false, model: '', attempt: null, observed: {}});
    this.timer = null;
    this.revision = 0;
    this.closed = false;
    this.running = null;
    this.lastError = null;
    if (this.data.attempt?.state === 'sending') this.data.attempt.state = 'uncertain';
  }

  save() {
    atomicWrite(this.file, this.data);
  }

  /** 当前账号（同步/异步函数或字符串）；未识别或解析失败按无归属处理，绝不冒充。 */
  async resolveAccount() {
    if (!this.timedWindows || this.accountId == null) return null;
    try {
      const value = typeof this.accountId === 'function' ? await this.accountId() : this.accountId;
      return value ? String(value) : null;
    } catch { return null; }
  }

  /** 生效窗口列表；旧配置无 windows 字段时等价于原来的双窗口全开。 */
  selectedWindows() {
    return Array.isArray(this.data.windows) ? this.data.windows : ['fiveHour', 'weekly'];
  }

  scheduleSettings() {
    try { return normalizeFiveHourSchedule(this.data.fiveHourSchedule); }
    catch { return normalizeFiveHourSchedule(); }
  }

  timed() {
    return this.timedWindows && this.selectedWindows().includes('fiveHour') && this.scheduleSettings().enabled;
  }

  coversSlot(value, slot) {
    const resetsAt = Date.parse(value.resetsAt || '');
    return value.remainingPercent < 100 && Number.isFinite(resetsAt) && resetsAt > this.now() && resetsAt - 18000000 >= slot.at - 1000;
  }

  dailyPlan() {
    return this.data.dailySchedule ?? {enabled: false, times: ['08:00'], timeZone: 'Asia/Shanghai'};
  }

  /** @param {{enabled?:boolean, model?:string, windows?:string[], fiveHourSchedule?:object, dailySchedule?:object}} input */
  configure(input = {}) {
    const hasWindows = this.timedWindows && input.windows !== undefined;
    const hasSchedule = this.timedWindows && input.fiveHourSchedule !== undefined;
    const daily = this.sourceId === 'ecnu' && input.dailySchedule !== undefined
      ? normalizeFiveHourSchedule(input.dailySchedule) : null;
    if (daily && (daily.times.length !== 1 || daily.timeZone !== 'Asia/Shanghai')) throw Error('请选择一个北京时间');
    if (!daily && typeof input.enabled !== 'boolean' && input.model === undefined && !hasWindows && !hasSchedule) throw Error('没有可保存的预热设置');
    // 先全部校验再落盘，任何一项无效都不部分保存（与 Codex 预热一致）。
    let model;
    if (input.model !== undefined) {
      model = String(input.model || '').trim();
      if (this.sourceId === 'ecnu' && model && !this.models.includes(model)) throw Error('ECNU 模型无效');
      if (model.length > 256 || /[\r\n\0]/.test(model)) throw Error('暖机模型无效');
    }
    let windows;
    if (hasWindows) {
      if (!Array.isArray(input.windows) || !input.windows.length || input.windows.some((name) => name !== 'fiveHour' && name !== 'weekly')) throw Error('请选择有效的额度窗口');
      windows = [...new Set(input.windows)];
    }
    const schedule = hasSchedule ? normalizeFiveHourSchedule(input.fiveHourSchedule) : undefined;
    if (this.sourceId === 'ecnu') {
      const plan = this.dailyPlan();
      if ((daily && (daily.enabled !== plan.enabled || daily.times[0] !== plan.times[0])) ||
          (input.enabled === true && !this.data.enabled)) {
        this.data.dailySince = this.now();
        this.data.observed = {};
      }
      if (daily) this.data.dailySchedule = daily;
    }
    if (typeof input.enabled === 'boolean') this.data.enabled = input.enabled;
    if (model !== undefined) this.data.model = model;
    if (windows) this.data.windows = windows;
    if (schedule) this.data.fiveHourSchedule = schedule;
    this.revision++;
    this.save();
    this.reschedule();
    return this.state();
  }

  state() {
    const schedule = this.timedWindows ? this.scheduleSettings() : undefined;
    return {
      sourceId: this.sourceId,
      enabled: this.data.enabled === true,
      model: this.data.model || '',
      defaultModel: this.defaultModel,
      ...(this.sourceId === 'ecnu' ? {dailySchedule: this.dailyPlan()} : {}),
      models: this.models,
      ...(this.timedWindows ? {windows: this.selectedWindows(), fiveHourSchedule: schedule, nextFiveHourAt: this.data.enabled && this.timed() ? fiveHourSlots(schedule, this.now()).next?.at || null : null} : {}),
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
    if (this.timed()) {
      const now = this.now(), next = fiveHourSlots(this.scheduleSettings(), now).next?.at;
      if (next > now) delay = Math.min(delay, next - now);
    }
    if (this.sourceId === 'ecnu' && this.data.enabled && this.dailyPlan().enabled) {
      const now = this.now();
      const next = fiveHourSlots(this.dailyPlan(), now).next;
      if (next) delay = Math.min(delay, next.at - now);
    }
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
    if (this.sourceId === 'ecnu') return this.checkEcnu();
    const account = this.timedWindows ? await this.resolveAccount() : null;
    // 已配置账号解析但当前未识别：整轮跳过，不拿无归属样本误触发。
    if (this.timedWindows && this.accountId != null && !account) return;
    let points;
    try {
      points = (await this.history.history({source: this.sourceId, days: 1, ...(account ? {accountId: account} : {})})).points || [];
    } catch (error) {
      this.lastError = error.message;
      return;
    }
    const current = windowState(points, this.sourceId, account);
    if (!current.size) return; // 没读到窗口就不判断，避免把「读取失败」当成额度消失
    if (this.timedWindows) return this.checkAgy(current, account);
    return this.checkLegacy(current);
  }

  async checkEcnu() {
    if (!this.history.enabled('ecnu')) return;
    const quota = this.history.ecnu;
    const sample = quota.cached[0];
    const now = this.now();
    const at = quota.dispatchSample().availableAt;
    if (!at || now - at > 12 * 60000) return;
    const plan = this.dailyPlan();
    if (plan.enabled) {
      // 北京时间按自然日去重，忙时只顺延到当天结束。
      const date = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
      const due = Date.parse(date + 'T' + plan.times[0] + ':00+08:00');
      if (now < due || due < this.data.dailySince || date === this.data.dailySent) return;
      const revision = this.revision;
      if (!(await this.idle()) || this.closed || revision !== this.revision ||
          sample !== quota.cached[0] || quota.dispatchSample().availableAt !== at ||
          !this.history.enabled('ecnu') || this.now() >= Date.parse(date + 'T16:00Z')) return;
      this.data.dailySent = date;
      return this.sendOnce(['daily']);
    }
    const windows = sample.windows.filter(w => w.windowType);
    const observed = {...this.data.observed};
    const resets = [];
    for (const w of windows) {
      const end = Date.parse(w.resetsAt);
      if (!(end > now)) return;
      const before = observed[w.windowType];
      // 忙时保留旧边界。正常调用已启动新周期时无需再发。
      if (before && at >= before && end > before && w.remaining === w.limit) resets.push(w.windowType);
      observed[w.windowType] = end;
    }
    if (resets.length) {
      const revision = this.revision;
      if (!(await this.idle()) || this.closed || revision !== this.revision ||
          sample !== quota.cached[0] || quota.dispatchSample().availableAt !== at ||
          !this.history.enabled('ecnu')) return;
    }
    if (JSON.stringify(observed) === JSON.stringify(this.data.observed)) return;
    this.data.observed = observed;
    this.save();
    if (resets.length) return this.sendOnce(resets);
  }

  async checkLegacy(current) {
    const previous = this.data.observed || {};
    const resets = [];
    for (const [key, value] of current) {
      if (detectReset(previous[key], value)) resets.push(value);
    }
    this.data.observed = Object.fromEntries([...current.entries()].map(([key, value]) => [key, {remainingPercent: value.remainingPercent, resetsAt: value.resetsAt, at: value.at}]));
    this.save();
    if (!resets.length) return;
    if (!(await this.idle())) return;
    return this.sendOnce(resets.map(item => item.key));
  }

  async sendOnce(windows) {
    const model = this.data.model || this.defaultModel;
    this.data.attempt = {state: 'sending', at: this.now(), windows, model};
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

  async checkAgy(current, account) {
    const now = this.now();
    const revision = this.revision;
    const selected = this.selectedWindows();
    // 定时只在明确启用时接管 5h；关闭时 5h 回落原重置判定（与 Codex 一致）。
    const schedule = this.timed() ? this.scheduleSettings() : null;
    const slot = schedule ? fiveHourSlots(schedule, now).due : null;
    const previous = this.data.observed || {};
    const observed = {};
    const pendingResets = new Map((Array.isArray(this.data.pendingResets) ? this.data.pendingResets : []).map((item) => [item.obsKey, item]));
    const currentByObsKey = new Map();
    const detected = new Set();
    let pendingTimed = null;
    for (const [key, value] of current) {
      const obsKey = account ? `${account}\0${key}` : key;
      currentByObsKey.set(obsKey, value);
      const prev = previous[obsKey];
      observed[obsKey] = {remainingPercent: value.remainingPercent, resetsAt: value.resetsAt, at: value.at};
      const kind = agyWindowKind(value);
      if (kind === 'fiveHour' && schedule) {
        const cycle = `${account ?? ''}|${slot?.key ?? ''}`;
        if (!slot || this.data.fiveHourSlots?.[cycle]) {
          // 无到期时段或已处理：不由重置判定接管（定时模式下该时段已了结）。
        } else if (this.coversSlot(value, slot)) {
          recordFiveHourSlot(this.data, {cycle, slot}, 'covered', now);
          this.data.attempt = {state: 'covered', at: now, windows: ['fiveHour'], plannedAt: slot.at};
        } else {
          pendingTimed = {cycle, slot, account};
        }
        continue;
      }
      // 缺省 windows（旧配置/只改定时）按默认双窗口 Gemini 处理：未分类或
      // 非 Gemini 池的重置不触发，与 Codex 默认 weekly 的窗口选择一致。
      if (!kind || !selected.includes(kind)) continue;
      if (kind === 'fiveHour' && this.data.fiveHourNotBefore > now) continue;
      const cycle = String(prev?.resetsAt || value.resetsAt || value.at);
      if (detectReset(prev, value) && this.data.cycles?.[obsKey] !== cycle) {
        pendingResets.set(obsKey, {obsKey, kind, key, cycle});
        detected.add(obsKey);
      }
    }
    // 上一 tick 已记录但本 tick 未发送的重置仍可触发；自然请求先消耗则覆盖清除。
    for (const [obsKey, item] of pendingResets) {
      const value = currentByObsKey.get(obsKey);
      // 切入定时模式前积压的 5h reset 必须清掉，不得在非定时时段补发。
      if (!value || !item.kind || !selected.includes(item.kind) || (schedule && item.kind === 'fiveHour')) { pendingResets.delete(obsKey); continue; }
      if (!detected.has(obsKey) && value.remainingPercent < 100) {
        (this.data.cycles ??= {})[obsKey] = item.cycle;
        pendingResets.delete(obsKey);
      }
    }
    this.data.observed = observed;
    this.data.pendingResets = [...pendingResets.values()];
    if (pendingTimed) this.data.pendingFiveHour = pendingTimed;
    else delete this.data.pendingFiveHour;
    this.save();
    const resets = [...pendingResets.values()];
    const eligible = [...resets];
    if (pendingTimed) eligible.push({timed: true, kind: 'fiveHour', cycle: pendingTimed.cycle, slot: pendingTimed.slot});
    if (!eligible.length) return;
    if (!(await this.idle())) return;
    // 先 await 账号再查关停/配置：await 期间的改配置必须能被本轮发现。
    const currentAccount = await this.resolveAccount();
    if (this.closed || !this.data.enabled || revision !== this.revision || currentAccount !== account) return;
    const model = this.data.model || this.defaultModel;
    this.data.attempt = {state: 'sending', at: now, windows: [...new Set(eligible.map((item) => item.kind || item.key))], ...(pendingTimed ? {plannedAt: pendingTimed.slot.at} : {}), model};
    // 发送前先落去重记录：同批双窗口、并发 tick 与重启都不会重复发送。
    for (const item of resets) { (this.data.cycles ??= {})[item.obsKey] = item.cycle; pendingResets.delete(item.obsKey); }
    this.data.pendingResets = [...pendingResets.values()];
    if (pendingTimed) {
      recordFiveHourSlot(this.data, pendingTimed, 'sending', now);
      delete this.data.pendingFiveHour;
    }
    const fiveHourNow = [...current.values()].find((value) => agyWindowKind(value) === 'fiveHour');
    if (fiveHourNow && eligible.some((item) => item.kind === 'fiveHour')) {
      const resetAt = Date.parse(fiveHourNow.resetsAt || '');
      this.data.fiveHourNotBefore = Number.isFinite(resetAt) && resetAt > now ? Math.min(resetAt, now + 18000000) : now + 18000000;
    }
    this.save();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 70000);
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

/** 建立各服务的预热实例。history 需要提供 history({source,days,accountId?})。 */
export function createSourceWarmups({directory, history, idle, accountId = null}) {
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
    timedWindows: true,
    accountId,
  });
  const ecnu = new SourceWarmup({
    sourceId: 'ecnu', directory, history, idle,
    defaultModel: 'ecnu-plus', models: ['ecnu-plus', 'ecnu-max'], send: warmEcnu,
  });
  return {ecnu, opencode, agy};
}
