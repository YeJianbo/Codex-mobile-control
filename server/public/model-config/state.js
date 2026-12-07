/**
 * Model config snapshot store.
 *
 * One snapshot per settings page: the shared picker catalog (GET /api/models)
 * joined with the per-harness sources. Follows the DSH ModelsSettingsStore
 * shape in miniature — a generation guard so the newest load wins, subscribe()
 * for re-render, and pure join helpers so the renderer never patches data.
 *
 * Everything displayed here comes from live endpoints; there are no hardcoded
 * model lists, effort levels, or window sizes. An absent value is carried as
 * `inherited: true` — the renderer labels it 继承, it is never backfilled with
 * a default number.
 */
import { modelHarness } from '/console/assets/model-identity.js';

export const HARNESS_LABELS = {
  codex: 'Codex', claude: 'Claude Code', deepseek: 'DeepSeek Harness', hermes: 'Hermes',
  opencode: 'OpenCode', zcode: 'ZCode', pi: 'Pi', commandcode: 'Command Code',
  antigravity: 'Antigravity', grok: 'Grok Build', acp: '自定义 ACP',
};

const OFFICIAL_GROUP = '__official__';

function text(value) { return typeof value === 'string' ? value : ''; }

export function createModelConfigStore({ api }) {
  const listeners = new Set();
  const state = {
    status: 'idle', error: '', harness: 'codex', loading: false, loadedAt: 0,
    models: [], pending: [], backends: [],
    consoleState: null, userSettings: null, accounts: null, opencode: null, harnesses: null, claude: null,
    loadSeq: 0, catalogError: '', harnessError: '',
  };

  function emit() { for (const listener of listeners) listener(state); }

  function subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }

  async function loadCatalog(seq, refresh = false) {
    state.catalogError = '';
    emit();
    try {
      const result = await api('/api/models?agents=all&partial=1' + (refresh ? '&refresh=1' : ''), { timeout: 20000 });
      if (seq !== state.loadSeq) return;
      state.models = Array.isArray(result.models) ? result.models : [];
      state.pending = Array.isArray(result.pending) ? result.pending : [];
      state.backends = Array.isArray(result.backends) ? result.backends : [];
    } catch (error) {
      if (seq !== state.loadSeq) return;
      state.catalogError = error?.message || '模型目录读取失败';
    }
    emit();
  }

  async function loadHarnessSource(seq, harness, refresh = false) {
    state.harnessError = '';
    emit();
    const get = async (path, fallback) => {
      try { return await api(path, { timeout: 30000 }); }
      catch (error) { if (seq === state.loadSeq) state.harnessError = (state.harnessError ? state.harnessError + '；' : '') + error?.message; return fallback; }
    };
    let snapshot = null;
    if (harness === 'codex') {
      const [consoleState, userSettings] = await Promise.all([
        get('/api/console-management/state', null),
        get('/api/settings/user', null),
      ]);
      if (seq !== state.loadSeq) return;
      snapshot = { consoleState, userSettings };
      state.consoleState = consoleState; state.userSettings = userSettings?.settings || null;
    } else if (harness === 'deepseek' || harness === 'hermes') {
      const accounts = await get(`/api/console-management/model-accounts?editable=1${refresh ? '&refresh=1' : ''}`, null);
      if (seq !== state.loadSeq) return;
      snapshot = accounts;
      state.accounts = accounts;
    } else if (harness === 'opencode') {
      const opencode = await get('/api/console-management/opencode', null);
      if (seq !== state.loadSeq) return;
      snapshot = opencode;
      state.opencode = opencode;
    } else if (harness === 'claude') {
      const [harnesses, claude] = await Promise.all([
        get('/api/console-management/harnesses', null),
        get('/api/console-management/claude-accounts', null),
      ]);
      if (seq !== state.loadSeq) return;
      snapshot = { harnesses, claude };
      state.harnesses = harnesses; state.claude = claude;
    } else {
      snapshot = {};
    }
    if (seq !== state.loadSeq) return;
    state.harness = harness;
    state.loadedAt = Date.now();
    void snapshot;
    emit();
  }

  async function load(harness = state.harness, { refresh = false } = {}) {
    const seq = ++state.loadSeq;
    state.loading = true; state.error = '';
    emit();
    await Promise.all([loadCatalog(seq, refresh), loadHarnessSource(seq, harness, refresh)]);
    state.loading = false;
    state.error = state.catalogError || state.harnessError;
    emit();
  }

  function setHarness(harness) {
    if (state.harness === harness && state.loadedAt) { emit(); return; }
    state.harness = harness;
    emit();
    void load(harness);
  }

  const catalogFor = (harness) => state.models.filter((model) => (model.harness || modelHarness(model)) === harness);

  function relayRow(provider, modelId) {
    const slug = provider.id + '::' + modelId;
    const settings = provider.modelSettings?.[modelId] || {};
    const catalog = state.models.find((model) => model.model === slug);
    const displayNameSet = typeof settings.displayName === 'string' && settings.displayName.length > 0;
    const contextSet = Number.isInteger(settings.contextWindow) && settings.contextWindow > 0;
    const providerDefault = Number.isInteger(provider.contextWindow) && provider.contextWindow > 0 ? provider.contextWindow : undefined;
    const catalogContext = Number.isInteger(catalog?.contextWindow) && catalog.contextWindow > 0 ? catalog.contextWindow : undefined;
    const contextWindow = contextSet ? settings.contextWindow : (catalogContext ?? providerDefault);
    return {
      slug, id: modelId, providerId: provider.id, kind: 'relay',
      displayName: displayNameSet ? settings.displayName : (catalog?.displayName || modelId),
      displayNameInherited: !displayNameSet,
      contextWindow,
      contextInherited: !contextSet,
      contextSource: contextSet ? 'model' : (catalogContext ? 'catalog' : (providerDefault ? 'provider' : 'none')),
      maxOutputTokens: undefined, maxInherited: true, maxSource: 'none',
      efforts: Array.isArray(catalog?.supportedReasoningEfforts) ? catalog.supportedReasoningEfforts.map((entry) => entry.reasoningEffort) : [],
      effortDefault: catalog?.defaultReasoningEffort || '',
      enabled: settings.enabled === false ? false : (catalog ? catalog.available !== false : true),
      available: catalog ? catalog.available !== false : false,
      unavailableReason: catalog?.unavailableReason || '',
      settings,
      route: settings.route || null,
      hasKey: Boolean(provider.hasKey),
    };
  }

  function catalogRow(model, kind) {
    const contextWindow = Number.isInteger(model.contextWindow) && model.contextWindow > 0 ? model.contextWindow : undefined;
    return {
      slug: model.model, id: model.model, kind,
      displayName: model.displayName || model.model, displayNameInherited: true,
      contextWindow, contextInherited: true, contextSource: contextWindow ? 'catalog' : 'none',
      maxOutputTokens: undefined, maxInherited: true, maxSource: 'none',
      efforts: Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts.map((entry) => entry.reasoningEffort) : [],
      effortDefault: model.defaultReasoningEffort || '',
      enabled: model.available !== false,
      available: model.available !== false,
      unavailableReason: model.unavailableReason || '',
      providerId: model.providerId || '', providerName: model.providerName || '',
      settings: null, route: null,
    };
  }

  function groupByProvider(rows) {
    const groups = new Map();
    for (const row of rows) {
      const key = row.providerName || row.providerId || '目录模型';
      if (!groups.has(key)) groups.set(key, { id: key, name: key, readOnly: true, models: [] });
      groups.get(key).models.push(row);
    }
    return [...groups.values()];
  }

  /** Joined view for the active harness: provider cards with model rows. */
  function harnessGroups(harness = state.harness) {
    if (harness === 'codex') {
      const providers = Array.isArray(state.consoleState?.providers) ? state.consoleState.providers : [];
      const cards = providers.map((provider) => ({
        id: provider.id, name: provider.name, kind: 'relay-provider',
        baseUrl: provider.baseUrl || '', enabled: Boolean(provider.enabled), hasKey: Boolean(provider.hasKey),
        keyCount: provider.keyCount || 0, contextWindow: provider.contextWindow, readOnly: false,
        models: (Array.isArray(provider.models) ? provider.models : []).map((modelId) => relayRow(provider, modelId)),
      }));
      const official = catalogFor('codex').filter((model) => !String(model.model).includes('::') && model.modelProvider !== 'aimami_local');
      if (official.length) cards.unshift({
        id: OFFICIAL_GROUP, name: '官方目录（只读名称与窗口，跟随 Codex 目录）', kind: 'official', readOnly: true,
        baseUrl: '', enabled: true, hasKey: true, keyCount: 0, contextWindow: undefined,
        models: official.map((model) => catalogRow(model, 'official')),
      });
      return cards;
    }
    if (harness === 'deepseek' || harness === 'hermes') {
      const account = Array.isArray(state.accounts?.accounts) ? state.accounts.accounts.find((entry) => entry.app === harness) : null;
      const rows = catalogFor(harness).map((model) => ({ ...catalogRow(model, 'account-model'), providerName: model.providerName || account?.provider || harness }));
      const card = {
        id: harness, name: account?.name || HARNESS_LABELS[harness], kind: 'account',
        baseUrl: account?.baseUrl || '', apiMode: account?.apiMode || '', provider: account?.provider || '',
        model: account?.model || '', modelChoices: Array.isArray(account?.modelChoices) ? account.modelChoices : [],
        providerChoices: Array.isArray(account?.providerChoices) ? account.providerChoices : [],
        hasKey: Boolean(account?.hasKey), keyWritable: account?.keyWritable !== false, installed: Boolean(account?.installed),
        configured: Boolean(account?.configured), configPath: account?.configPath || '', oauthConfigured: Boolean(account?.oauthConfigured),
        error: account?.error || '', readOnly: false, models: rows,
      };
      return account || rows.length ? [card] : [];
    }
    if (harness === 'opencode') {
      const providers = Array.isArray(state.opencode?.providers) ? state.opencode.providers : [];
      return providers.map((provider) => ({
        id: provider.id, name: provider.name || provider.id, kind: 'opencode-provider', readOnly: true,
        baseUrl: provider.baseUrl || '', enabled: provider.enabled !== false, hasKey: Boolean(provider.hasKey),
        keySource: provider.keySource || '', npm: provider.npm || '',
        models: (Array.isArray(provider.models) ? provider.models : []).map((entry) => {
          const slug = 'opencode::' + provider.id + '/' + entry.id;
          const catalog = state.models.find((model) => model.model === slug);
          return { ...catalogRow(catalog || { model: slug, displayName: entry.name || entry.id, harness: 'opencode', providerId: provider.id, providerName: provider.name }, 'opencode-model'), id: entry.id, nativeName: entry.name || '' };
        }),
      }));
    }
    const rows = catalogFor(harness).map((model) => catalogRow(model, 'catalog'));
    return groupByProvider(rows);
  }

  /** Current default model + effort for harnesses that expose one. */
  function defaults(harness = state.harness) {
    if (harness === 'codex') {
      const model = state.consoleState?.config?.model || state.userSettings?.model || '';
      return { model, effort: state.userSettings?.reasoningEffort || '' };
    }
    if (harness === 'opencode') return { model: state.opencode?.model || '', smallModel: state.opencode?.smallModel || '' };
    return {};
  }

  function accountByApp(app) {
    return Array.isArray(state.accounts?.accounts) ? state.accounts.accounts.find((entry) => entry.app === app) || null : null;
  }

  /** Source fingerprint of one editable slice, for write-time conflict checks. */
  function fingerprint(harness, target) {
    if (harness === 'codex' && target.model) {
      const provider = (state.consoleState?.providers || []).find((entry) => entry.id === target.providerId);
      if (!provider) return 'missing';
      return JSON.stringify({
        models: provider.models, enabled: provider.enabled, contextWindow: provider.contextWindow,
        settings: provider.modelSettings?.[target.model] || null,
        route: (state.consoleState?.models || []).find((row) => row.id === target.providerId + '::' + target.model)?.route || null,
      });
    }
    if (harness === 'codex' && target.kind === 'effort') return JSON.stringify([state.userSettings?.model, state.userSettings?.reasoningEffort]);
    if ((harness === 'deepseek' || harness === 'hermes') && target.kind === 'account') {
      const account = accountByApp(harness);
      return account ? JSON.stringify([account.provider, account.baseUrl, account.model, account.apiMode, account.hasKey]) : 'missing';
    }
    if (harness === 'opencode' && target.kind === 'model') return JSON.stringify([state.opencode?.model, state.opencode?.smallModel]);
    return 'none';
  }

  return { state, emit, subscribe, load, loadCatalog, setHarness, harnessGroups, defaults, accountByApp, fingerprint, catalogFor };
}
