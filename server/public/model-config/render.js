/**
 * Model config UI (settings page section).
 *
 * Layout follows the DSH ModelsSection hierarchy in miniature:
 *   harness tabs -> provider/account cards -> model rows -> row disclosure.
 * One disclosure open at a time; busy locks submit but never close; failures
 * keep the draft and show outcome wording written|conflict|refused locally.
 * Every value on screen comes from the live snapshot in state.js; blanks mean
 * 继承 and are labelled as such — no hardcoded model list, effort set, or
 * window-size fallback exists anywhere in this module.
 */
import { createModelConfigStore, HARNESS_LABELS } from '/console/assets/model-config-state.js';
import { createModelConfigAdapters, outcomeOf, outcomeMessage } from '/console/assets/model-config-adapters.js';
import { formatCapacity, validateRowDraft, validateEffortChoice } from '/console/assets/model-config-validate.js';

const TAB_ORDER = ['codex', 'claude', 'deepseek', 'hermes', 'opencode', 'zcode', 'pi', 'commandcode', 'antigravity', 'grok', 'acp'];

function api(path, { method = 'GET', body, timeout = 30000 } = {}) {
  let token = '';
  try { token = localStorage.getItem('cmc.token') || ''; } catch { /* storage disabled */ }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  return fetch(path, {
    method,
    headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: controller.signal,
  }).then(async (response) => {
    let data = {};
    try { data = await response.json(); } catch { /* empty body */ }
    if (!response.ok) {
      const error = new Error(data?.error || ('请求失败（HTTP ' + response.status + '）'));
      error.status = response.status;
      throw error;
    }
    return data;
  }).catch((error) => {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw Object.assign(new Error('请求超时，请重试'), { status: 0 });
    throw error;
  }).finally(() => clearTimeout(timer));
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node[key] = value;
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

const effortLabel = (value) => ({
  default: '默认', __default: '默认', off: '关', none: '无', minimal: '极低', low: '低',
  medium: '中', high: '高', xhigh: '极高', max: '超高', ultra: '最高',
}[value] || value);

const protocolLabel = (value) => ({
  'anthropic-messages': 'Anthropic Messages', anthropic_messages: 'Anthropic Messages',
  'openai-responses': 'OpenAI Responses', codex_responses: 'OpenAI Responses', responses: 'OpenAI Responses',
  'openai-completions': 'OpenAI Chat Completions', chat_completions: 'OpenAI Chat Completions',
  'openai-chat-completions': 'OpenAI Chat Completions',
}[value] || value || '');

function capacityPill(row) {
  const context = row.contextInherited
    ? el('span', { class: 'mc9-pill mc9-inherit', title: row.contextSource === 'catalog' ? '继承目录值' : row.contextSource === 'provider' ? '继承中转默认' : '未提供' },
        '上下文 ', row.contextWindow ? formatCapacity(row.contextWindow) : '—', ' · 继承')
    : el('span', { class: 'mc9-pill' }, '上下文 ', formatCapacity(row.contextWindow));
  const output = el('span', { class: 'mc9-pill mc9-inherit', title: '当前保存管线不存每模型最大输出，由服务端或供应商目录决定' }, '输出 继承');
  return el('span', { class: 'mc9-pills' }, context, output);
}

function effortBadge(row) {
  if (!row.efforts.length) return el('span', { class: 'mc9-pill mc9-inherit', title: '目录未返回该模型的思考档位' }, '档位未提供');
  return el('span', { class: 'mc9-pill', title: '会话内可选档位（来自实时目录）' }, '档位 ', row.efforts.map(effortLabel).join('/'));
}

/* Shared fuzzy matching (same algorithm as the chat model dialog): case- and
 * separator-insensitive, multi-term AND, ranked exact > prefix > contains >
 * provider > subsequence. -1 means at least one term matched nothing. */
function mc9NormalizeKey(text) {
  return String(text || '').toLowerCase().replace(/[\s_\-.]+/g, '');
}
function mc9IsSubsequence(needle, haystack) {
  let at = 0;
  for (const char of haystack) {
    if (char === needle[at]) at++;
    if (at >= needle.length) return true;
  }
  return at >= needle.length;
}
function mc9FuzzyScore(query, fields) {
  const queryKey = mc9NormalizeKey(query);
  if (!queryKey) return 0;
  const id = mc9NormalizeKey(fields.id), name = mc9NormalizeKey(fields.name), provider = mc9NormalizeKey(fields.provider);
  let total = 0;
  for (const term of queryKey.split(/\s+/).filter(Boolean)) {
    let best = -1;
    if (id === term) best = 1000;
    else if (id.startsWith(term)) best = 800;
    else if (id.includes(term)) best = 600;
    if (name === term) best = Math.max(best, 900);
    else if (name.startsWith(term)) best = Math.max(best, 700);
    else if (name.includes(term)) best = Math.max(best, 500);
    if (best < 0 && provider && provider.includes(term)) best = 300;
    if (best < 0 && mc9IsSubsequence(term, id)) best = 200;
    if (best < 0) return -1;
    total += best;
  }
  return total;
}

export function mountModelConfig(container) {
  const store = createModelConfigStore({ api });
  const adapters = createModelConfigAdapters({ api, state: store.state });
  const drafts = new Map();
  let openKey = '';

  const draft = (key, init = {}) => {
    if (!drafts.has(key)) drafts.set(key, { open: false, busy: false, error: '', notice: '', stale: false, fields: {}, extra: {}, ...init });
    return drafts.get(key);
  };

  const root = el('section', { class: 'settings-section mc9-section', id: 'sec-model-config', 'aria-labelledby': 'mc9Title' });
  const statusRegion = el('div', { class: 'mc9-status', role: 'status' });
  const tabsBox = el('div', { class: 'mc9-tabs', role: 'tablist', 'aria-label': '选择助手' });
  const searchBox = el('input', {
    class: 'mc9-search', type: 'search', placeholder: '搜索模型：ID、显示名或供应商（支持 glm53 这类省分隔符写法）',
    'aria-label': '搜索模型', autocomplete: 'off', spellcheck: 'false',
    oninput: () => applyModelFilter(),
  });
  const body = el('div', { class: 'mc9-body' });
  root.append(
    el('div', { class: 'section-heading' },
      el('h2', { id: 'mc9Title', text: '模型配置' }),
      el('button', { class: 'icon-button', type: 'button', 'aria-label': '刷新模型配置', title: '刷新', onclick: () => void refresh(true) }, '⟳')),
    el('p', { class: 'mc9-hint muted' }, '字段唯一入口：显示名、上下文窗口、最大输出与思考档位只在这里编辑；空值表示继承，界面不会写死默认数字。'),
    statusRegion, tabsBox, searchBox, body,
  );
  container.append(root);

  store.subscribe(() => render());

  async function refresh(force = false) {
    await store.load(store.state.harness, { refresh: force });
  }

  function setHarness(harness) { store.setHarness(harness); }

  function statusNode() {
    const state = store.state;
    statusRegion.replaceChildren();
    if (state.loading) statusRegion.append(el('p', { class: 'muted', text: '正在读取模型与助手状态…' }));
    else {
      const bits = [];
      if (state.catalogError) bits.push('模型目录：' + state.catalogError);
      if (state.harnessError) bits.push(HARNESS_LABELS[state.harness] + '：' + state.harnessError);
      if (bits.length) {
        statusRegion.append(el('p', { class: 'mc9-error', role: 'alert', text: bits.join('；') }),
          el('button', { class: 'button secondary compact', type: 'button', onclick: () => void refresh() }, '重新读取'));
      } else if (state.loadedAt) {
        statusRegion.append(el('p', { class: 'muted mc9-loaded', text: '已读取 · ' + new Date(state.loadedAt).toLocaleTimeString() }));
      }
    }
  }

  function renderTabs() {
    const state = store.state;
    const present = new Set(TAB_ORDER);
    for (const backend of state.backends || []) if (backend?.agent) present.add(backend.agent);
    for (const model of state.models) { const harness = model.harness; if (harness && HARNESS_LABELS[harness]) present.add(harness); }
    tabsBox.replaceChildren();
    for (const harness of TAB_ORDER) {
      if (!present.has(harness)) continue;
      const backend = (state.backends || []).find((entry) => entry.agent === harness);
      const unavailable = backend && backend.available === false;
      const pending = (state.pending || []).includes(harness);
      const tab = el('button', {
        class: 'mc9-tab' + (state.harness === harness ? ' active' : '') + (unavailable ? ' unavailable' : ''),
        type: 'button', role: 'tab', 'aria-selected': state.harness === harness ? 'true' : 'false',
        title: unavailable ? (backend.reason || '该助手当前不可用') : pending ? '目录读取中' : HARNESS_LABELS[harness],
        onclick: () => setHarness(harness),
      }, HARNESS_LABELS[harness] || harness, unavailable || pending ? el('span', { class: 'mc9-dot ' + (pending ? 'pending' : 'off') }) : null);
      tabsBox.append(tab);
    }
  }

  function render() {
    statusNode();
    renderTabs();
    body.replaceChildren();
    const harness = store.state.harness;
    if (harness === 'codex') body.append(renderCodex());
    else if (harness === 'deepseek' || harness === 'hermes') body.append(renderAccountHarness(harness));
    else if (harness === 'opencode') body.append(renderOpenCode());
    else body.append(renderReadOnlyHarness(harness));
    applyModelFilter();
  }

  // Search filters existing row nodes only (per keystroke class toggling, no card
  // rebuild); rows match on display name, full slug and their provider card title.
  function applyModelFilter() {
    const query = searchBox.value.trim();
    body.querySelectorAll('.mc9-filter-empty').forEach((node) => node.remove());
    const rows = [...body.querySelectorAll('.mc9-row')];
    const cards = [...body.querySelectorAll('.mc9-card')];
    if (!query) {
      rows.forEach((row) => { row.hidden = false; });
      cards.forEach((cardNode) => { cardNode.hidden = false; });
      return;
    }
    let visibleRows = 0;
    for (const row of rows) {
      const provider = row.closest('.mc9-card')?.querySelector('.mc9-card-head strong')?.textContent || '';
      const score = mc9FuzzyScore(query, {
        id: row.querySelector('.mc9-row-id')?.textContent || '',
        name: row.querySelector('.mc9-row-title')?.textContent || '',
        provider,
      });
      row.hidden = score < 0;
      if (!row.hidden) visibleRows++;
    }
    for (const cardNode of cards) {
      const cardRows = [...cardNode.querySelectorAll('.mc9-row')];
      cardNode.hidden = cardRows.length > 0 && cardRows.every((row) => row.hidden);
    }
    if (!visibleRows) body.append(el('p', { class: 'mc9-filter-empty muted', text: '没有匹配的模型；清空搜索框恢复完整目录。' }));
  }

  function card(pieces) {
    return el('div', { class: 'mc9-card' }, ...pieces);
  }

  function cardHead({ title, badges = [], meta = '' }) {
    return el('div', { class: 'mc9-card-head' },
      el('strong', { text: title }),
      el('span', { class: 'mc9-badges' }, ...badges),
      meta ? el('span', { class: 'mc9-meta muted', text: meta }) : null);
  }

  function badge(textValue, tone = '') { return el('span', { class: 'mc9-badge ' + tone, text: textValue }); }

  function outcomeLine(key) {
    const entry = drafts.get(key);
    if (!entry) return null;
    const bits = [];
    if (entry.notice) bits.push(el('p', { class: 'mc9-notice', text: entry.notice }));
    if (entry.error) bits.push(el('p', { class: 'mc9-error', role: 'alert', text: entry.error }));
    return bits.length ? el('div', { class: 'mc9-outcome' }, ...bits) : null;
  }

  /* ---------------- Codex: relay providers + official catalog ---------------- */

  function renderCodex() {
    const state = store.state;
    const wrap = el('div');
    const defaultsInfo = store.defaults('codex');
    const groups = store.harnessGroups('codex');
    if (!state.consoleState) {
      wrap.append(card([cardHead({ title: 'Codex 中转状态不可用' }),
        el('p', { class: 'muted', text: state.harnessError || '尚未读取到电脑端中转配置。' }),
        el('button', { class: 'button secondary compact', type: 'button', onclick: () => void refresh() }, '重试')]));
      return wrap;
    }
    wrap.append(renderCodexDefaults(defaultsInfo, groups));
    for (const group of groups) wrap.append(renderCodexProvider(group, defaultsInfo));
    return wrap;
  }

  function renderCodexDefaults(defaultsInfo, groups) {
    const key = 'codex:defaults';
    const entry = draft(key);
    const rows = groups.flatMap((group) => group.models);
    const defaultModel = rows.find((row) => row.slug === defaultsInfo.model);
    const modelLabel = defaultModel ? (defaultModel.displayName + '（' + defaultModel.slug + '）') : (defaultsInfo.model || '未设置');
    const choices = defaultModel?.efforts || [];
    const select = el('select', { id: 'mc9DefaultEffort', 'aria-label': '默认思考档位' });
    select.append(el('option', { value: '', text: '模型默认' }));
    for (const value of choices) select.append(el('option', { value, text: effortLabel(value) + ' · ' + value }));
    const desired = entry.fields.effort !== undefined ? entry.fields.effort : (defaultsInfo.effort || '');
    if (choices.some((value) => value === desired)) select.value = desired; else select.value = '';
    select.onchange = () => { entry.fields.effort = select.value; entry.error = ''; entry.notice = ''; };
    const save = async () => {
      const value = entry.fields.effort !== undefined ? entry.fields.effort : (defaultsInfo.effort || '');
      const invalid = validateEffortChoice(choices, value);
      if (invalid) { entry.error = invalid; render(); return; }
      entry.busy = true; entry.error = ''; entry.notice = ''; render();
      try {
        await adapters.saveCodexDefaultEffort({ reasoningEffort: value, captured: store.fingerprint('codex', { kind: 'effort' }) });
        entry.notice = '已保存并回读确认：默认思考档位已生效'; entry.fields.effort = undefined;
        await store.load('codex');
      } catch (error) {
        entry.error = outcomeText(error);
      } finally { entry.busy = false; render(); }
    };
    return card([
      cardHead({ title: 'Codex 默认模型', badges: [badge('思考档位唯一入口', 'mc9-badge-soft')], meta: '' }),
      el('div', { class: 'form-grid mc9-default-grid' },
        el('label', {}, '默认模型', el('input', { value: modelLabel, readonly: true, 'aria-readonly': 'true', title: '默认模型在会话或完整配置中切换，这里展示实时值' })),
        el('label', {}, '推理强度（写入 Codex 默认设置）', select)),
      outcomeLine(key),
      el('div', { class: 'button-row' },
        el('button', { class: 'button compact', type: 'button', disabled: entry.busy || !defaultModel, onclick: save }, entry.busy ? '保存中…' : '保存思考档位')),
    ]);
  }

  function renderCodexProvider(group, defaultsInfo) {
    const official = group.kind === 'official';
    const head = cardHead({
      title: group.name,
      badges: [
        official ? badge('官方目录', 'mc9-badge-soft') : (group.enabled ? badge('已启用') : badge('未启用', 'mc9-badge-warn')),
        group.hasKey ? badge('密钥已配置') : badge('缺少密钥', 'mc9-badge-warn'),
        group.contextWindow ? badge('中转默认窗口 ' + formatCapacity(group.contextWindow)) : null,
      ].filter(Boolean),
      meta: official ? '' : group.baseUrl,
    });
    const rows = group.models.map((row) => renderCodexRow(row, group, defaultsInfo));
    return card([head, el('div', { class: 'mc9-rows' }, ...rows)]);
  }

  function renderCodexRow(row, group, defaultsInfo) {
    const isDefault = defaultsInfo.model === row.slug;
    const titleBits = [
      el('span', { class: 'mc9-row-title' }, row.displayName,
        row.displayNameInherited ? el('span', { class: 'mc9-tag', text: '继承' }) : null,
        isDefault ? el('span', { class: 'mc9-tag mc9-tag-accent', text: '默认' }) : null),
      el('span', { class: 'mc9-row-id muted', text: row.slug }),
      capacityPill(row), effortBadge(row),
      row.available ? null : el('span', { class: 'mc9-pill mc9-pill-warn', title: row.unavailableReason || '当前不可用' }, '不可用'),
    ];
    if (group.readOnly) {
      return el('div', { class: 'mc9-row mc9-row-static' }, ...titleBits,
        el('span', { class: 'muted mc9-field-note', text: '官方目录模型只读；能力跟随 Codex 官方目录。' }));
    }
    const key = 'codex:row:' + row.slug;
    const entry = draft(key);
    const open = openKey === key;
    const rowNode = el('div', { class: 'mc9-row' + (open ? ' open' : '') + (row.available ? '' : ' unavailable') });
    const toggle = () => {
      openKey = open ? '' : key;
      if (!open) { entry.fields = {}; entry.error = ''; entry.notice = ''; }
      render();
      if (!open) rowNode.querySelector('.mc9-editor input')?.focus();
    };
    rowNode.append(
      el('div', { class: 'mc9-row-main' },
        el('button', { class: 'mc9-row-toggle', type: 'button', 'aria-expanded': open ? 'true' : 'false', onclick: toggle }, ...titleBits),
        el('label', { class: 'mc9-switch' },
          el('input', { type: 'checkbox', role: 'switch', checked: row.enabled, disabled: entry.busy, 'aria-label': '启用 ' + row.slug,
            onchange: (event) => void saveRow(row, group, { enabled: event.target.checked }, key) }),
          el('span', { text: '启用' }))),
      open ? renderCodexEditor(row, group, key, entry) : null,
      open ? outcomeLine(key) : null,
    );
    return rowNode;
  }

  function renderCodexEditor(row, group, key, entry) {
    const fields = entry.fields;
    const nameInput = el('input', {
      value: fields.displayName !== undefined ? fields.displayName : (row.displayNameInherited ? '' : row.displayName),
      placeholder: '留空 = 继承目录名称（当前 ' + row.displayName + '）', maxlength: 160, 'aria-label': '显示名',
      oninput: (event) => { fields.displayName = event.target.value; },
    });
    const contextValue = fields.contextWindowText !== undefined ? fields.contextWindowText : (row.contextInherited ? '' : formatCapacity(row.contextWindow));
    const contextInput = el('input', {
      value: contextValue, inputmode: 'text', placeholder: '留空 = 继承（当前生效 ' + (row.contextWindow ? formatCapacity(row.contextWindow) : '未提供') + '）',
      'aria-label': '上下文窗口，可用 256K / 1M / 裸数字', oninput: (event) => { fields.contextWindowText = event.target.value; },
    });
    const contextNote = el('p', { class: 'muted mc9-field-note', text: '支持 256K / 1M / 裸数字；清空恢复继承，不会写入默认值。' });
    const cancel = () => { openKey = ''; drafts.delete(key); render(); };
    const save = () => {
      const parsed = validateRowDraft({ displayName: nameInput.value, contextWindowText: contextInput.value, maxOutputText: '' });
      if (parsed.error) { entry.error = parsed.error.message; render(); return; }
      const changes = {};
      if (fields.displayName !== undefined || nameInput.value !== (row.displayNameInherited ? '' : row.displayName)) changes.displayName = parsed.displayName;
      const originalText = row.contextInherited ? '' : formatCapacity(row.contextWindow);
      if (contextInput.value !== originalText || fields.contextWindowText !== undefined) {
        changes.contextWindow = parsed.contextWindow === undefined ? (row.contextInherited ? undefined : null) : parsed.contextWindow;
        if (changes.contextWindow === undefined) delete changes.contextWindow;
      }
      void saveRow(row, group, changes, key);
    };
    return el('div', { class: 'mc9-editor', role: 'group', 'aria-label': '编辑模型 ' + row.slug, 'data-editor': '1' },
      el('div', { class: 'form-grid' },
        el('label', {}, '显示名', nameInput),
        el('label', {}, '上下文窗口', contextInput, contextNote)),
      el('p', { class: 'muted mc9-field-note', text: '最大输出：当前保存管线不存每模型最大输出，显示为继承；窗口与最大输出的组合校验在可编辑该字段的管线上生效。' }),
      el('div', { class: 'button-row' },
        el('button', { class: 'button compact', type: 'button', disabled: entry.busy, onclick: save }, entry.busy ? '保存中…' : '保存'),
        el('button', { class: 'button secondary compact', type: 'button', onclick: cancel }, '取消')));
  }

  async function saveRow(row, group, changes, key) {
    const entry = draft(key);
    entry.busy = true; entry.error = ''; entry.notice = ''; render();
    try {
      const result = await adapters.saveCodexModelSettings({
        slug: row.slug, providerId: group.id, changes,
        captured: store.fingerprint('codex', { model: row.slug, providerId: group.id }),
      });
      entry.notice = '已保存并回读确认（' + result.outcome + '）';
      openKey = '';
      drafts.delete(key);
      await store.load('codex');
    } catch (error) {
      entry.busy = false;
      entry.error = outcomeText(error);
      if (outcomeOf(error) === 'conflict') entry.stale = true;
      render();
      return;
    }
    entry.busy = false;
    render();
  }

  /* ---------------- deepseek / hermes account cards ---------------- */

  function renderAccountHarness(harness) {
    const state = store.state;
    const groups = store.harnessGroups(harness);
    const wrap = el('div');
    if (!groups.length) {
      wrap.append(card([cardHead({ title: HARNESS_LABELS[harness] }),
        el('p', { class: 'muted', text: state.harnessError || '未读取到该助手的供应商配置。' }),
        el('button', { class: 'button secondary compact', type: 'button', onclick: () => void refresh() }, '重试')]));
      return wrap;
    }
    for (const account of groups) wrap.append(renderAccountCard(harness, account));
    return wrap;
  }

  function renderAccountCard(harness, account) {
    const key = harness + ':account';
    const entry = draft(key);
    const fields = entry.fields;
    const f = (name, fallback) => fields[name] !== undefined ? fields[name] : fallback;
    const providerChoices = account.providerChoices || [];
    const providerSelect = el('select', { 'aria-label': '供应商' });
    const known = new Set(providerChoices.map((choice) => choice.id));
    if (account.provider && !known.has(account.provider)) providerSelect.append(el('option', { value: account.provider, text: account.provider + '（当前）' }));
    for (const choice of providerChoices) providerSelect.append(el('option', { value: choice.id, text: choice.name + ' · ' + protocolLabel(choice.apiMode) }));
    if (!providerChoices.length && !account.provider) providerSelect.append(el('option', { value: '', text: '未提供供应商列表' }));
    providerSelect.value = f('provider', account.provider || providerChoices[0]?.id || '');
    providerSelect.onchange = () => {
      fields.provider = providerSelect.value;
      const choice = providerChoices.find((row) => row.id === providerSelect.value);
      if (choice) { fields.baseUrl = choice.baseUrl; fields.apiMode = choice.apiMode; if (!fields.model) fields.model = ''; }
      render();
    };
    const baseUrlInput = el('input', { value: f('baseUrl', account.baseUrl || ''), placeholder: 'https://…/v1', 'aria-label': '服务地址', oninput: (event) => { fields.baseUrl = event.target.value; } });
    const modelList = el('datalist', { id: 'mc9ModelChoices-' + harness });
    for (const choice of account.modelChoices || []) modelList.append(el('option', { value: typeof choice === 'string' ? choice : (choice.model || choice.id || '') }));
    if (entry.extra.models) for (const choice of entry.extra.models) modelList.append(el('option', { value: choice }));
    const modelInput = el('input', { value: f('model', account.model || ''), list: modelList.id, placeholder: '模型 ID（可从“获取模型”选择）', 'aria-label': '模型 ID', oninput: (event) => { fields.model = event.target.value; } });
    const keyInput = el('input', { type: 'password', value: '', autocomplete: 'new-password', placeholder: account.hasKey ? '已配置 · 留空保留现有密钥' : '填写 API Key', 'aria-label': 'API Key（只写）', oninput: (event) => { fields.apiKey = event.target.value; } });
    const apiMode = fields.apiMode !== undefined ? fields.apiMode : (providerChoices.find((row) => row.id === providerSelect.value)?.apiMode || account.apiMode || '');

    const invalid = () => {
      const url = String(f('baseUrl', account.baseUrl || '')).trim();
      try { const parsed = new URL(url); if (!['http:', 'https:'].includes(parsed.protocol)) return '服务地址必须是 http(s) URL'; } catch { return '请填写有效的服务地址'; }
      if (!String(f('model', account.model || '')).trim()) return '请填写模型 ID';
      return '';
    };

    const save = async () => {
      const problem = invalid();
      if (problem) { entry.error = problem; render(); return; }
      entry.busy = true; entry.error = ''; entry.notice = ''; render();
      try {
        await adapters.saveModelAccount({
          app: harness, provider: providerSelect.value, baseUrl: baseUrlInput.value.trim(),
          model: modelInput.value.trim(), apiMode, apiKey: keyInput.value,
          captured: store.fingerprint(harness, { kind: 'account' }),
        });
        entry.notice = '已保存并回读确认：供应商与默认模型已生效';
        fields.apiKey = ''; keyInput.value = '';
        await store.load(harness, { refresh: true });
      } catch (error) { entry.error = outcomeText(error); }
      finally { entry.busy = false; render(); }
    };

    const fetchModels = async () => {
      entry.busy = true; entry.error = ''; entry.notice = ''; render();
      try {
        const result = await adapters.fetchAccountModels({ app: harness, provider: providerSelect.value, baseUrl: baseUrlInput.value.trim(), apiMode, apiKey: keyInput.value });
        const ids = (result.models || result.modelChoices || []).map((row) => typeof row === 'string' ? row : (row.model || row.id || '')).filter(Boolean);
        entry.extra.models = ids;
        entry.notice = ids.length ? '已获取 ' + ids.length + ' 个模型候选' + (result.truncated ? '（已截断）' : '') : '端点未返回模型列表';
      } catch (error) { entry.error = outcomeText(error); }
      finally { entry.busy = false; render(); }
    };

    const test = async () => {
      entry.busy = true; entry.error = ''; entry.notice = ''; render();
      try {
        const result = await adapters.testModelAccount({ app: harness, provider: providerSelect.value, baseUrl: baseUrlInput.value.trim(), model: modelInput.value.trim(), apiMode, apiKey: keyInput.value });
        const message = result?.message || '';
        if (result?.ok === false) entry.error = '测试未通过：' + (message || '请检查地址、密钥与模型');
        else entry.notice = message ? '测试通过：' + message : '测试通过';
      } catch (error) { entry.error = outcomeText(error); }
      finally { entry.busy = false; render(); }
    };

    const rows = account.models.map((row) => el('div', { class: 'mc9-row mc9-row-static' },
      el('span', { class: 'mc9-row-title' }, row.displayName),
      el('span', { class: 'mc9-row-id muted', text: row.slug }),
      capacityPill(row), effortBadge(row),
      row.available ? null : el('span', { class: 'mc9-pill mc9-pill-warn' }, '不可用')));

    return card([
      cardHead({
        title: account.name || HARNESS_LABELS[harness],
        badges: [
          account.installed ? badge('已安装') : badge('未安装', 'mc9-badge-warn'),
          account.configured ? badge('已配置') : badge('未配置', 'mc9-badge-warn'),
          account.hasKey ? badge('密钥已配置') : (account.oauthConfigured ? badge('OAuth 已授权') : badge('缺少密钥', 'mc9-badge-warn')),
          apiMode ? badge(protocolLabel(apiMode), 'mc9-badge-soft') : null,
        ].filter(Boolean),
        meta: account.configPath || account.baseUrl || '',
      }),
      el('div', { class: 'form-grid' },
        el('label', {}, '供应商', providerSelect),
        el('label', {}, '服务地址', baseUrlInput),
        el('label', {}, '模型', modelInput, modelList),
        el('label', {}, 'API Key（只写，不回显）', keyInput)),
      outcomeLine(key),
      el('div', { class: 'button-row' },
        el('button', { class: 'button secondary compact', type: 'button', disabled: entry.busy, onclick: fetchModels }, '获取模型'),
        el('button', { class: 'button secondary compact', type: 'button', disabled: entry.busy, onclick: test }, '测试连接'),
        el('button', { class: 'button compact', type: 'button', disabled: entry.busy, onclick: save }, entry.busy ? '保存中…' : '保存配置')),
      el('p', { class: 'muted mc9-field-note', text: '模型级显示名/窗口/最大输出由 ' + HARNESS_LABELS[harness] + ' 的桌面配置管理（' + (account.configPath || '原生配置文件') + '），此处统一维护端点、协议、默认模型与密钥。' }),
      rows.length ? el('div', { class: 'mc9-rows' }, ...rows) : null,
    ]);
  }

  /* ---------------- OpenCode ---------------- */

  function renderOpenCode() {
    const state = store.state;
    const wrap = el('div');
    if (!state.opencode) {
      wrap.append(card([cardHead({ title: 'OpenCode' }), el('p', { class: 'muted', text: state.harnessError || '尚未读取到 OpenCode 配置。' }),
        el('button', { class: 'button secondary compact', type: 'button', onclick: () => void refresh() }, '重试')]));
      return wrap;
    }
    wrap.append(renderOpenCodeDefaults());
    for (const group of store.harnessGroups('opencode')) {
      wrap.append(card([cardHead({
        title: group.name,
        badges: [group.enabled ? badge('已启用') : badge('已停用', 'mc9-badge-warn'), group.hasKey ? badge('密钥已配置') : badge('缺少密钥', 'mc9-badge-warn'), group.npm ? badge(group.npm, 'mc9-badge-soft') : null].filter(Boolean),
        meta: group.baseUrl || '',
      }), el('div', { class: 'mc9-rows' }, ...group.models.map((row) => el('div', { class: 'mc9-row mc9-row-static' },
        el('span', { class: 'mc9-row-title' }, row.displayName),
        el('span', { class: 'mc9-row-id muted', text: 'opencode::' + group.id + '/' + row.id }),
        capacityPill(row), effortBadge(row)))),
      el('p', { class: 'muted mc9-field-note', text: '供应商与模型清单由 OpenCode 本机配置管理（含模型上下文/输出上限），此处只读；默认模型可在上方切换（预览-应用两段式）。' })]));
    }
    return wrap;
  }

  function renderOpenCodeDefaults() {
    const key = 'opencode:model';
    const entry = draft(key);
    const defaultsInfo = store.defaults('opencode');
    const options = store.catalogFor('opencode').map((model) => model.model);
    const select = el('select', { 'aria-label': 'OpenCode 默认模型' });
    if (defaultsInfo.model && !options.includes(defaultsInfo.model)) select.append(el('option', { value: defaultsInfo.model, text: defaultsInfo.model + '（当前）' }));
    for (const value of options) select.append(el('option', { value, text: value }));
    select.value = entry.fields.model !== undefined ? entry.fields.model : (defaultsInfo.model || options[0] || '');
    select.onchange = () => { entry.fields.model = select.value; };
    const smallInput = el('input', { value: entry.fields.smallModelText !== undefined ? entry.fields.smallModelText : (defaultsInfo.smallModel || ''), placeholder: '留空 = 自动选择；填写小模型 ID', 'aria-label': '小模型', oninput: (event) => { entry.fields.smallModelText = event.target.value; } });
    const save = async () => {
      entry.busy = true; entry.error = ''; entry.notice = ''; render();
      try {
        const small = entry.fields.smallModelText !== undefined ? smallInput.value.trim() : undefined;
        await adapters.saveOpenCodeModel({ model: select.value, smallModel: small, captured: store.fingerprint('opencode', { kind: 'model' }) });
        entry.notice = '已保存并回读确认：OpenCode 默认模型已生效';
        await store.load('opencode');
      } catch (error) { entry.error = outcomeText(error); }
      finally { entry.busy = false; render(); }
    };
    return card([
      cardHead({ title: 'OpenCode 默认模型', badges: [badge('预览-应用两段式', 'mc9-badge-soft')] }),
      el('div', { class: 'form-grid' },
        el('label', {}, '默认模型', select),
        el('label', {}, '小模型（可选）', smallInput)),
      outcomeLine(key),
      el('div', { class: 'button-row' }, el('button', { class: 'button compact', type: 'button', disabled: entry.busy || !options.length, onclick: save }, entry.busy ? '保存中…' : '保存（预览并应用）')),
    ]);
  }

  /* ---------------- read-only harnesses ---------------- */

  function readOnlyGuide(harness) {
    if (harness === 'zcode') return 'ZCode 的供应商、模型能力（上下文/最大输出/档位）与登录状态由 ZCode 桌面端管理，网关只读展示。';
    if (harness === 'claude') return 'Claude Code 的官方登录账号与中转配置档统一在手机端「Claude Code」入口或本机 CC Switch 管理，此处只读展示当前配置档与目录。';
    if (harness === 'pi') return 'Pi 的供应商、模型与 ChatGPT 授权统一在下方「Pi 供应商与模型」区块维护，此处展示实时目录。';
    if (harness === 'acp') return '自定义 ACP 助手的可执行文件与启动参数统一在「自定义 ACP 助手」区块维护，此处展示实时目录。';
    if (harness === 'antigravity') return 'Antigravity（AGY）的 CLI / 桌面双账号、额度与分流在手机端「AGY / Antigravity」或后台管理中切换，此处展示实时目录。';
    return '该助手的供应商与模型能力由其本机配置管理，网关只读展示。';
  }

  function jumpToSection(id) {
    const target = document.getElementById(id);
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function renderReadOnlyHarness(harness) {
    const groups = store.harnessGroups(harness);
    const wrap = el('div');
    wrap.append(el('p', { class: 'mc9-guide muted' }, readOnlyGuide(harness)));
    if (harness === 'pi' && document.getElementById('sec-pi-providers')) {
      wrap.append(el('div', { class: 'button-row' },
        el('button', { class: 'button secondary compact', type: 'button', onclick: () => jumpToSection('sec-pi-providers') }, '管理 Pi 供应商与 ChatGPT 授权')));
    }
    if (harness === 'acp' && document.getElementById('customAcpSettings')) {
      wrap.append(el('div', { class: 'button-row' },
        el('button', { class: 'button secondary compact', type: 'button', onclick: () => jumpToSection('customAcpSettings') }, '管理自定义 ACP 助手')));
    }
    if (harness === 'claude' && Array.isArray(store.state.harnesses?.apps?.claude?.profiles)) {
      const profiles = store.state.harnesses.apps.claude.profiles || [];
      const profileRows = profiles.slice(0, 12).map((profile) => el('div', { class: 'mc9-row mc9-row-static' },
        el('span', { class: 'mc9-row-title' }, profile.name || profile.id),
        el('span', { class: 'mc9-row-id muted', text: profile.source || '本机' }),
        profile.category === 'official' ? badge('官方登录', 'mc9-badge-soft') : badge('中转服务', 'mc9-badge-soft'),
        profile.selectedInCCSwitch ? badge('CC Switch 当前', 'mc9-badge-soft') : null));
      wrap.append(card([
        cardHead({ title: 'Claude Code 配置档', badges: [badge(profiles.length + ' 个', 'mc9-badge-soft')] }),
        el('div', { class: 'mc9-rows' }, ...profileRows),
      ]));
    }
    if (!groups.length) {
      wrap.append(card([cardHead({ title: HARNESS_LABELS[harness] || harness }),
        el('p', { class: 'muted', text: store.state.harnessError || '目录暂未返回该助手的模型。' }),
        el('button', { class: 'button secondary compact', type: 'button', onclick: () => void refresh() }, '重新读取')]));
      return wrap;
    }
    for (const group of groups) {
      wrap.append(card([cardHead({ title: group.name, badges: [badge('只读', 'mc9-badge-soft')] }),
        el('div', { class: 'mc9-rows' }, ...group.models.map((row) => el('div', { class: 'mc9-row mc9-row-static' },
          el('span', { class: 'mc9-row-title' }, row.displayName),
          el('span', { class: 'mc9-row-id muted', text: row.slug }),
          capacityPill(row), effortBadge(row),
          row.available ? null : el('span', { class: 'mc9-pill mc9-pill-warn' }, '不可用'))))]));
    }
    return wrap;
  }

  function outcomeText(error) {
    const outcome = outcomeOf(error);
    if (outcome === 'conflict') return '冲突，未写入：' + outcomeMessage(error);
    if (outcome === 'refused') return '被拒绝，草稿已保留：' + outcomeMessage(error);
    return '保存失败，草稿已保留：' + outcomeMessage(error);
  }

  /* keyboard: Escape cancels the open editor (wherever focus went after a
     re-render); Enter submits the editor the focus is currently inside */
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && openKey && !document.querySelector('dialog[open]')) {
      drafts.delete(openKey);
      openKey = '';
      render();
      return;
    }
    if (event.key === 'Enter' && event.target instanceof HTMLElement && root.contains(event.target)) {
      const editor = event.target.closest('[data-editor]');
      if (!editor || event.target.tagName === 'SELECT' || event.target.tagName === 'TEXTAREA') return;
      event.preventDefault();
      editor.querySelector('button.button.compact')?.click();
    }
  });

  // Shared snapshot bridge: model-controls.js reads the preferred model from
  // here instead of its own hardcoded fallback chain.
  window.__modelConfig = {
    getSnapshot() {
      return { harness: store.state.harness, models: store.state.models, defaults: store.defaults() };
    },
    preferredModel(harness, models) {
      const wanted = store.defaults(harness)?.model;
      return wanted && Array.isArray(models) && models.some((model) => model.model === wanted) ? wanted : undefined;
    },
  };

  void store.load(store.state.harness);
  return { root, store, refresh: () => refresh(true) };
}

function boot() {
  if (document.getElementById('sec-model-config')) return;
  const page = document.getElementById('settingsPage');
  const content = page?.querySelector('.settings-content');
  const anchor = document.getElementById('sec-model');
  if (!page || !content || !anchor) return;
  const mounted = mountModelConfig(content);
  // place the section right after the legacy 模型 section
  anchor.after(mounted.root);
  const nav = page.querySelector('.settings-nav');
  if (nav && !nav.querySelector('[data-settings-nav="sec-model-config"]')) {
    const button = el('button', { type: 'button', 'data-settings-nav': 'sec-model-config', text: '模型配置' });
    button.onclick = () => {
      for (const item of nav.querySelectorAll('[data-settings-nav]')) {
        const on = item === button;
        item.classList.toggle('active', on);
        if (on) item.setAttribute('aria-current', 'true'); else item.removeAttribute('aria-current');
      }
      mounted.root.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    const modelButton = nav.querySelector('[data-settings-nav="sec-model"]');
    modelButton?.after(button);
  }
}

if (document.getElementById('settingsPage')) boot();
