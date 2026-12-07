/**
 * Harness -> endpoint adapters.
 *
 * The renderer produces field-level intents; each adapter translates them into
 * the pipeline that actually owns the storage and reports one of three
 * outcomes, mirroring DSH SettingsWriteOutcome:
 *   written  - endpoint accepted AND a fresh read-back shows the new value
 *   conflict - the source changed underneath us (or the backend said so)
 *   refused  - the backend rejected the payload; the draft is preserved
 *
 * Nothing here invents defaults: omitted fields stay omitted (inherit), and
 * merged writes re-read the CURRENT server-side entry first, so an edit can
 * never silently drop fields it did not touch. A `null` change value means
 * "clear this field" and drops the key; `undefined` means "not touched".
 */

const CONSOLE = '/api/console-management';

export class ModelConfigRefused extends Error {
  constructor(message, status) { super(message); this.name = 'ModelConfigRefused'; this.kind = 'refused'; this.status = status; }
}
export class ModelConfigConflict extends Error {
  constructor(message) { super(message); this.name = 'ModelConfigConflict'; this.kind = 'conflict'; }
}

export function outcomeOf(error) {
  if (error?.kind === 'conflict') return 'conflict';
  if (error?.kind === 'refused') return 'refused';
  const status = error?.status;
  if (status === 409 || status === 423) return 'conflict';
  if (Number.isInteger(status) && status >= 400 && status < 500) return 'refused';
  return 'error';
}

export function outcomeMessage(error) {
  return error?.message || '保存失败，请稍后重试';
}

export function createModelConfigAdapters({ api, state }) {

  async function readConsoleState() {
    return api(CONSOLE + '/state', { timeout: 30000 });
  }

  /**
   * Codex relay model row: field-level patch via POST model/settings.
   * The server replaces the model's whole settings entry with the validated
   * payload, so we build the merged entry from a FRESH read (this is also the
   * concurrency check: if the fresh row no longer matches the fingerprint
   * captured at load time, someone else edited it and we refuse to write).
   * changes: {displayName?: string|undefined, contextWindow?: number|null, enabled?: boolean}
   */
  async function saveCodexModelSettings({ slug, providerId, changes = {}, captured }) {
    const consoleState = await readConsoleState();
    const provider = (consoleState.providers || []).find((row) => row.id === providerId);
    if (!provider) throw new ModelConfigConflict('该中转已不存在，请刷新后重试');
    const modelId = slug.startsWith(providerId + '::') ? slug.slice(providerId.length + 2) : slug;
    if (!Array.isArray(provider.models) || !provider.models.includes(modelId)) throw new ModelConfigConflict('该模型已不在中转列表中，请刷新后重试');
    const freshSettings = provider.modelSettings?.[modelId] || {};
    const freshFingerprint = state.fingerprint('codex', {
      model: slug, providerId,
      // fingerprint() reads from the store snapshot; compare against the same
      // slice read fresh so a concurrent edit between load and save is caught.
    }) ;
    const freshSlice = JSON.stringify({
      models: provider.models, enabled: provider.enabled, contextWindow: provider.contextWindow,
      settings: freshSettings,
      route: (consoleState.models || []).find((row) => row.id === slug)?.route || null,
    });
    if (captured !== undefined && captured !== freshSlice && captured !== freshFingerprint) {
      throw new ModelConfigConflict('该模型配置刚被其他编辑修改过，为避免覆盖已取消本次保存，请刷新后重试');
    }
    const entry = { ...freshSettings };
    if (changes.displayName !== undefined) {
      const name = String(changes.displayName).trim();
      if (name) entry.displayName = name; else delete entry.displayName;
    }
    if (changes.contextWindow !== undefined) {
      if (changes.contextWindow === null) delete entry.contextWindow;
      else entry.contextWindow = changes.contextWindow;
    }
    if (changes.enabled !== undefined) {
      if (changes.enabled === null) delete entry.enabled;
      else entry.enabled = Boolean(changes.enabled);
    }
    await api(CONSOLE + '/model/settings', { method: 'POST', timeout: 30000, body: { id: slug, settings: entry } });
    const verify = await verifyCodexModelSettings({ slug, providerId, changes });
    if (!verify.ok) throw new ModelConfigConflict('保存后回读不一致：' + verify.detail);
    return { outcome: 'written', verified: verify.actual };
  }

  async function verifyCodexModelSettings({ slug, providerId, changes }) {
    let consoleState;
    try { consoleState = await readConsoleState(); }
    catch (error) { return { ok: false, detail: '回读失败（' + outcomeMessage(error) + '）' }; }
    const provider = (consoleState.providers || []).find((row) => row.id === providerId);
    const modelId = slug.startsWith(providerId + '::') ? slug.slice(providerId.length + 2) : slug;
    const actual = provider?.modelSettings?.[modelId] || null;
    if (!actual) return { ok: false, detail: '模型设置已不存在' };
    const problems = [];
    if (changes.displayName !== undefined) {
      const wanted = String(changes.displayName).trim();
      if (wanted && actual.displayName !== wanted) problems.push('显示名');
      if (!wanted && actual.displayName) problems.push('显示名清除');
    }
    if (changes.contextWindow !== undefined) {
      if (changes.contextWindow === null) { if (actual.contextWindow !== undefined) problems.push('上下文窗口清除'); }
      else if (Number(actual.contextWindow) !== Number(changes.contextWindow)) problems.push('上下文窗口');
    }
    if (changes.enabled !== undefined && changes.enabled !== null) {
      const actualEnabled = actual.enabled !== false;
      if (actualEnabled !== Boolean(changes.enabled)) problems.push('启用状态');
    }
    return problems.length ? { ok: false, detail: problems.join('、') + '未生效' } : { ok: true, actual };
  }

  /**
   * Codex default reasoning effort. GET-merge-PUT on /api/settings/user: the
   * PUT body carries only reasoningEffort and the gateway leaves every other
   * TOML key untouched, so no full-form round trip is needed.
   */
  async function saveCodexDefaultEffort({ reasoningEffort, captured }) {
    const fresh = await api('/api/settings/user', { timeout: 20000 });
    const freshSlice = JSON.stringify([fresh.settings?.model, fresh.settings?.reasoningEffort]);
    if (captured !== undefined && captured !== freshSlice && captured !== state.fingerprint('codex', { kind: 'effort' })) {
      throw new ModelConfigConflict('默认模型设置刚被修改过，为避免覆盖已取消本次保存，请刷新后重试');
    }
    await api('/api/settings/user', { method: 'PUT', timeout: 30000, body: { reasoningEffort: reasoningEffort || '' } });
    const verify = await api('/api/settings/user', { timeout: 20000 });
    if ((verify.settings?.reasoningEffort || '') !== (reasoningEffort || '')) {
      throw new ModelConfigConflict('保存后回读不一致：推理强度未生效');
    }
    return { outcome: 'written', verified: verify.settings };
  }

  /** deepseek/hermes account block. Blank apiKey stays blank = keep stored key. */
  async function saveModelAccount({ app, provider, baseUrl, model, apiMode, apiKey, captured }) {
    const freshList = await api(CONSOLE + '/model-accounts?editable=1', { timeout: 30000 });
    const fresh = (freshList.accounts || []).find((row) => row.app === app);
    const freshSlice = fresh ? JSON.stringify([fresh.provider, fresh.baseUrl, fresh.model, fresh.apiMode, fresh.hasKey]) : 'missing';
    if (captured !== undefined && captured !== freshSlice && captured !== state.fingerprint(app, { kind: 'account' })) {
      throw new ModelConfigConflict('该账号配置刚被修改过，为避免覆盖已取消本次保存，请刷新后重试');
    }
    const body = { app, provider, baseUrl, model, ...(apiMode ? { apiMode } : {}) };
    const trimmedKey = String(apiKey || '').trim();
    if (trimmedKey) body.apiKey = trimmedKey;
    try {
      await api(CONSOLE + '/model-accounts/save', { method: 'POST', timeout: 60000, body });
    } catch (error) {
      if (/配置已变化|重新预览|状态已变化/.test(error?.message || '')) throw new ModelConfigConflict(error.message);
      throw error;
    }
    const verify = await api(CONSOLE + '/model-accounts?editable=1&refresh=1', { timeout: 60000 });
    const account = (verify.accounts || []).find((row) => row.app === app);
    const problems = [];
    if (!account) problems.push('账号');
    else {
      if ((account.provider || '') !== (provider || '')) problems.push('供应商');
      if ((account.baseUrl || '').replace(/\/+$/, '') !== String(baseUrl || '').replace(/\/+$/, '')) problems.push('服务地址');
      if ((account.model || '') !== (model || '')) problems.push('模型');
    }
    if (problems.length) throw new ModelConfigConflict('保存后回读不一致：' + problems.join('、') + '未生效');
    return { outcome: 'written', verified: account };
  }

  async function fetchAccountModels({ app, provider, baseUrl, apiMode, apiKey }) {
    const body = { app, provider, baseUrl, ...(apiMode ? { apiMode } : {}) };
    const trimmedKey = String(apiKey || '').trim();
    if (trimmedKey) body.apiKey = trimmedKey;
    return api(CONSOLE + '/model-accounts/models', { method: 'POST', timeout: 45000, body });
  }

  async function testModelAccount(input) {
    return api(CONSOLE + '/model-accounts/test', { method: 'POST', timeout: 60000, body: input });
  }

  /** OpenCode default model: mandatory preview then explicit confirmed apply. */
  async function saveOpenCodeModel({ model, smallModel, captured }) {
    const fresh = await api(CONSOLE + '/opencode', { timeout: 30000 });
    const freshSlice = JSON.stringify([fresh.model, fresh.smallModel]);
    if (captured !== undefined && captured !== freshSlice && captured !== state.fingerprint('opencode', { kind: 'model' })) {
      throw new ModelConfigConflict('OpenCode 配置刚被修改过，为避免覆盖已取消本次保存，请刷新后重试');
    }
    const body = { model };
    if (smallModel !== undefined) body.smallModel = smallModel;
    const preview = await api(CONSOLE + '/opencode/model-preview', { method: 'POST', timeout: 30000, body });
    if (!preview?.planId) throw new ModelConfigConflict('OpenCode 状态已变化，请重新保存');
    if (preview.blockingCount) throw new ModelConfigRefused('仍有 ' + preview.blockingCount + ' 个会话正在运行，请结束后再切换默认模型', 409);
    try {
      await api(CONSOLE + '/opencode/model-apply', { method: 'POST', timeout: 60000, body: { planId: preview.planId, confirmed: true } });
    } catch (error) {
      if (/预览已过期|状态.*变化/.test(error?.message || '')) throw new ModelConfigConflict('OpenCode 预览已过期，请重新保存');
      throw error;
    }
    const verify = await api(CONSOLE + '/opencode', { timeout: 30000 });
    if ((verify.model || '') !== (model || '')) throw new ModelConfigConflict('保存后回读不一致：默认模型未生效');
    return { outcome: 'written', verified: verify };
  }

  return {
    saveCodexModelSettings, verifyCodexModelSettings, saveCodexDefaultEffort,
    saveModelAccount, fetchAccountModels, testModelAccount, saveOpenCodeModel,
  };
}
