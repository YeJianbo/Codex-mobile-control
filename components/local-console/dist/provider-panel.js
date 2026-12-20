// 供应商面板：一家供应商一张卡，卡片主色取它实际提供的模型品牌。
//
// 为什么重写。旧面板有三个结构性问题：
//   1. 按 baseUrl 把多家供应商并成「来源」，保存时只写回组内第一行，
//      同组其它行的模型、密钥、上下文会静默丢失；
//   2. 整个模块共用一个 host / state / reading，路由切换后旧实例继续
//      往新容器写，首次加载还会被挂载器里的 abort() 立刻取消，列表
//      永远停在「正在读取供应商…」；
//   3. 同一个 providers/save 有七处调用，payload 形状各不相同，有的带
//      keys、有的带 modelSettings、有的两者都带，改一处就丢一处字段。
//
// 现在：每个挂载点一个独立实例；所有写操作统一走 saveProvider()，
// payload 按 store.updateProvider 的完整契约构造；卡片主色取该供应商
// 实际提供的模型品牌（gpt→OpenAI、claude→Anthropic、gemini→Google…）。
import {api, confirmModal, esc} from './console-management-client.js';

// 品牌主色只用于一处：卡片左侧色条与名称标记。取值是各家 merch 里的
// 主色，不做渐变，避免在浅色底上压不住文字。
const BRANDS = {
  openai: {label: 'OpenAI', color: '#10a37f'},
  claude: {label: 'Anthropic', color: '#c15f3c'},
  gemini: {label: 'Google', color: '#3b82f6'},
  deepseek: {label: 'DeepSeek', color: '#4d6bfe'},
  grok: {label: 'xAI', color: '#262626'},
  glm: {label: '智谱', color: '#3b5bdb'},
  qwen: {label: '通义', color: '#615ced'},
  ecnu: {label: 'ECNU', color: '#285c46'},
  longcat: {label: 'LongCat', color: '#e8590c'},
  muse: {label: 'Muse', color: '#7c3aed'},
  minimax: {label: 'MiniMax', color: '#e03131'},
  moonshot: {label: 'Moonshot', color: '#16191e'},
  nvidia: {label: 'NVIDIA', color: '#76b900'},
  xiaomi: {label: '小米', color: '#ff6900'},
  hy: {label: '混元', color: '#0e7fc0'},
  hermes: {label: 'Hermes', color: '#7048e8'},
  step: {label: '阶跃', color: '#1098ad'},
  pi: {label: 'Pi', color: '#5f3dc4'},
};

// 品牌色只给两家有明确主题色的自有服务，其余第三方中转统一中性色。
// 之前按"卡里最多的模型品牌"上色，会把 Krill（挂了 grok/gemini/deepseek）
// 标成 xAI、把 HC 标成 OpenAI——那是模型家的色，不是这家供应商的，
// 而且模型一增删颜色就变。中转什么模型都可能有，用模型反推没有意义。
const PROVIDER_BRANDS = [
  ['ecnu', /(^|[\s._-])ecnu($|[\s._-])|华东师范/i, /(^|\.)ecnu\.(edu\.)?cn$/i, 'ECNU', '#285c46'],
  ['opencode', /opencode/i, /(^|\.)opencode\.ai$/i, 'OpenCode', '#e07b39'],
];

function accentOf(provider) {
  const name = String(provider.name || '');
  const urls = [provider.baseUrl, ...(provider.endpoints || [])].filter(Boolean).map(String);
  for (const [key, nameRe, hostRe, label, color] of PROVIDER_BRANDS) {
    const byHost = urls.some((url) => {
      try {
        return hostRe.test(new URL(url).hostname);
      } catch {
        return false;
      }
    });
    if (byHost || nameRe.test(name)) return {key, label, color};
  }
    // relay 没有品牌色，但全部涂成同一种灰会让十几张卡看起来一模一样。
  // 按名称做一次小哈希，在同一组明亮色相里取一个稳定值。
  const RELAY_ACCENTS = ['#3b82f6', '#8b5cf6', '#ec4899', '#14b8a6', '#f59e0b', '#0ea5e9', '#10b981', '#f43f5e'];
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return {key: 'relay', label: '中转', color: RELAY_ACCENTS[hash % RELAY_ACCENTS.length], slot: hash % RELAY_ACCENTS.length};
}

const capacity = (value) => {
  const n = Number(value) || 0;
  if (!n) return '—';
  if (n >= 1e6) return Number((n / 1e6).toFixed(n % 1e6 ? 1 : 0)) + 'M';
  if (n >= 1000) return Math.round(n / 1000) + 'K';
  return String(n);
};

const hostOf = (url) => {
  try {
    return new URL(url).host || url || '';
  } catch {
    return String(url || '');
  }
};

const modelOn = (provider, model) => (provider.modelSettings?.[model] || {}).enabled !== false;
const ready = (provider) => provider.enabled && provider.hasKey;

// 最后挂载的实例。面板同时只存在一个可见实例（#providers 或
// #modelAccounts 的 Codex 分区），「添加供应商」按钮据此找到目标。
let livePanel = null;
let panelSeq = 0;

// 前端只负责把完整记录送回去；合并与校验在 store.updateProvider 里。
// keys 只在编辑弹窗里随 apiKey 一起提交，行内改启用状态时不传，
// 免得把已有密钥记录覆盖成无 value 的空壳。
function payloadOf(provider, patch = {}) {
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    endpoints: provider.endpoints?.length ? provider.endpoints : [provider.baseUrl],
    models: provider.models || [],
    enabled: provider.enabled,
    contextWindow: provider.contextWindow,
    modelSettings: provider.modelSettings || {},
    ...patch,
  };
}

function cardHtml(provider) {
  const brand = accentOf(provider);
  const models = provider.models || [];
  const onCount = models.filter((model) => modelOn(provider, model)).length;
  const open = provider.enabled ? onCount : 0;
  const status = !provider.hasKey ? ['is-error', '缺密钥'] : !provider.enabled ? ['is-off', '已停用'] : ['is-on', '已启用'];
  return `<article class="pv-card ${provider.enabled ? '' : 'is-off'}" data-pv-id="${esc(provider.id)}" data-brand="${esc(brand.key)}" data-accent="${brand.slot ?? ''}">
    <header class="pv-head">
      <span class="pv-mark" aria-hidden="true">${esc(String(provider.name || '?').slice(0, 2))}</span>
      <div class="pv-id"><h3 title="${esc(provider.name)}">${esc(provider.name)}</h3><p class="pv-url" title="${esc(provider.baseUrl)}">${esc(hostOf(provider.baseUrl))}</p></div>
      <span class="pv-brand">${esc(brand.label)}</span>
      <span class="pv-stat" title="${models.length} 个模型，${onCount} 个可用">${open}/${models.length} 模型</span>
      <span class="pv-state ${status[0]}">${status[1]}</span>
      <label class="pv-switch" title="${provider.enabled ? '停用此供应商' : '启用此供应商'}"><input type="checkbox" data-pv-toggle aria-label="${provider.enabled ? '停用' : '启用'} ${esc(provider.name)}" ${provider.enabled ? 'checked' : ''}><span></span></label>
      <button type="button" class="pv-more" data-pv-menu aria-haspopup="menu" aria-expanded="false" aria-label="${esc(provider.name)} 更多操作">⋯</button>
      <div class="pv-menu" role="menu" hidden><button type="button" role="menuitem" data-pv-edit>编辑供应商</button><button type="button" role="menuitem" class="is-danger" data-pv-delete>删除供应商</button></div>
    </header>
    <ul class="pv-models">${models.map((model) => modelRowHtml(provider, model)).join('')}</ul>
    <details class="pv-extra"><summary>地址与密钥<small>${(provider.endpoints || []).length} 个地址 · ${provider.keyCount || 0} 个密钥</small></summary>
      <div class="pv-extra-body">
        <section><h4>请求地址</h4><ul>${(provider.endpoints || []).map((url) => `<li data-pv-endpoint="${esc(url)}"><code title="${esc(url)}">${esc(url)}</code>${(provider.endpoints || []).length > 1 ? `<button type="button" data-pv-endpoint-remove aria-label="移除地址 ${esc(url)}">移除</button>` : ''}</li>`).join('')}</ul>
          <form data-pv-endpoint-add><input name="endpoint" type="url" placeholder="https://api.example.com/v1" aria-label="新请求地址" required><button type="submit">添加地址</button></form></section>
        <section><h4>密钥</h4><ul>${(provider.keys || []).map((key) => `<li data-pv-key="${esc(key.id)}"><span title="${esc(key.label)}">${esc(key.label)}</span><code class="pv-secret" hidden></code><button type="button" data-pv-key-reveal aria-pressed="false" aria-label="查看密钥 ${esc(key.label)}">查看</button><button type="button" data-pv-key-remove aria-label="删除密钥 ${esc(key.label)}">删除</button></li>`).join('')}</ul>
          <form data-pv-key-add><input name="label" maxlength="40" aria-label="新密钥名称" placeholder="名称（可选）" autocomplete="off"><input name="value" type="text" class="secret-mask" aria-label="新密钥" placeholder="API Key" autocomplete="off" spellcheck="false" required><button type="submit">添加密钥</button></form></section>
      </div>
    </details>
  </article>`;
}

function modelRowHtml(provider, model) {
  const settings = provider.modelSettings?.[model] || {};
  const on = modelOn(provider, model);
  const alias = settings.displayName && settings.displayName !== model ? settings.displayName : '';
  const context = settings.contextWindow || provider.contextWindow;
  // 收起状态只显示一个名字：有显示名就用显示名，否则退回模型 ID。
  // 完整 ID 放进展开后的表单，不在行里重复一遍。
  return `<li class="pv-model ${on ? '' : 'is-off'}" data-pv-model="${esc(model)}">
    <button type="button" class="pv-model-open" data-pv-model-open aria-expanded="false" aria-label="编辑 ${esc(alias ? `${alias}（${model}）` : model)}" title="${esc(model)}">
      <span class="pv-model-label">${esc(alias || model)}</span>
    </button>
    <span class="pv-ctx" title="上下文窗口 ${esc(context)}">${capacity(context)}</span>
    <label class="pv-key" title="此模型使用的密钥"><select data-pv-model-key aria-label="${esc(model)} 使用的密钥"><option value="">自动</option>${(provider.keys || []).map((key) => `<option value="${esc(key.id)}" ${settings.keyId === key.id ? 'selected' : ''}>${esc(key.label)}</option>`).join('')}</select></label>
    <label class="pv-switch pv-switch-sm" title="${on ? '停用此模型' : '启用此模型'}"><input type="checkbox" data-pv-model-toggle aria-label="${on ? '停用' : '启用'} ${esc(alias || model)}" ${on ? 'checked' : ''}><span></span></label>
    <form class="pv-model-form" hidden data-pv-model-form>
      <label>模型 ID<input value="${esc(model)}" readonly></label>
      <label>显示名称<input name="displayName" maxlength="160" placeholder="留空使用模型 ID" value="${esc(alias)}"></label>
      <label>上下文窗口<input name="contextWindow" type="number" min="4096" max="2000000" step="1" required value="${esc(context)}"></label>
      <label>使用的密钥<select name="keyId"><option value="">自动</option>${(provider.keys || []).map((key) => `<option value="${esc(key.id)}" ${settings.keyId === key.id ? 'selected' : ''}>${esc(key.label)}</option>`).join('')}</select></label>
      <p class="pv-form-error" role="alert"></p>
      <div class="pv-form-actions"><button type="button" data-pv-model-cancel>取消</button><button type="submit">保存设置</button></div>
    </form>
  </li>`;
}

/**
 * 在一个容器里挂载供应商面板。同一容器重复调用返回同一实例；
 * 路由切换后旧实例随容器一起消失，不会写入新容器。
 */
export function mountProviderPanel(container) {
  if (!container || container.dataset.pvMounted) return null;
  container.dataset.pvMounted = '1';
  const state = {providers: [], search: '', filter: 'all', loading: true, loaded: false, failed: false};
  const panelId = ++panelSeq;
  let dialog = null;

  container.innerHTML = `<div class="pv-toolbar">
      <input type="search" data-pv-search aria-label="搜索供应商" placeholder="搜索供应商、地址或模型" autocomplete="off" spellcheck="false">
      <select data-pv-filter aria-label="供应商状态"><option value="all">全部状态</option><option value="on">已启用</option><option value="off">未启用</option><option value="error">缺密钥</option></select>
      <span class="pv-count" data-pv-count role="status"></span>
    </div>
    <p class="pv-error" data-pv-error role="alert" hidden></p>
    <div class="pv-list" data-pv-list aria-busy="true"><p class="pv-empty" role="status">正在读取供应商…</p></div>`;

  const list = container.querySelector('[data-pv-list]');
  const errorNode = container.querySelector('[data-pv-error]');
  const countNode = container.querySelector('[data-pv-count]');

  function showError(message) {
    errorNode.hidden = !message;
    errorNode.textContent = message || '';
  }

  function providerSearchText(provider) {
    const aliases = (provider.models || []).map((model) => provider.modelSettings?.[model]?.displayName || '');
    return [provider.name, provider.baseUrl, ...(provider.endpoints || []), ...(provider.models || []), ...aliases]
      .filter(Boolean).join(' ').toLowerCase();
  }

  function visibleProviders() {
    const query = state.search.trim().toLowerCase();
    return state.providers.filter((provider) => {
      if (state.filter === 'on' && !ready(provider)) return false;
      if (state.filter === 'off' && provider.enabled) return false;
      if (state.filter === 'error' && provider.hasKey) return false;
      if (!query) return true;
      return providerSearchText(provider).includes(query);
    });
  }

  function render() {
    if (!container.isConnected) return;
    const rows = visibleProviders();
    const total = state.providers.length;
    const usable = state.providers.filter(ready).length;
    const filtering = Boolean(state.search.trim()) || state.filter !== 'all';
    const failedEmpty = !state.loaded && state.failed && !state.loading;
    countNode.textContent = state.loading
      ? '读取中…'
      : failedEmpty
        ? '读取失败'
        : filtering
          ? `${rows.length} / ${total} 家`
          : `${total} 家 · ${usable} 家可用`;
    list.setAttribute('aria-busy', String(state.loading));
    if (!rows.length) {
      if (state.loading) {
        list.innerHTML = '<p class="pv-empty" role="status">正在读取供应商…</p>';
      } else if (failedEmpty) {
        list.innerHTML = '<div class="pv-empty"><p>无法读取供应商</p><button type="button" data-pv-retry>重新读取</button></div>';
      } else if (!total) {
        list.innerHTML = '<div class="pv-empty"><p>还没有供应商</p><button type="button" data-pv-add-provider>添加供应商</button></div>';
      } else {
        list.innerHTML = `<div class="pv-empty"><p>没有匹配的供应商</p>${filtering ? '<button type="button" data-pv-clear-filters>清除筛选</button>' : ''}</div>`;
      }
      return;
    }
    list.innerHTML = rows.map(cardHtml).join('');
    [...list.querySelectorAll('[data-pv-id]')].forEach((card, index) => {
      const trigger = card.querySelector('[data-pv-menu]');
      const menu = card.querySelector('.pv-menu');
      if (!trigger || !menu) return;
      const menuId = `pv-menu-${panelId}-${index}`;
      menu.id = menuId;
      trigger.setAttribute('aria-controls', menuId);
    });
  }

  // 每次读取按发起顺序编号。保存后的 reload 可能和另一次 reload 同时在飞，
  // 只有编号仍是最新的请求才能写供应商、错误、loading 或重绘。
  let latestRequest = 0;

  async function reload() {
    const ticket = ++latestRequest;
    const current = () => container.isConnected && ticket === latestRequest;
    // 新一轮读取把面板标回读取中；先发起的旧请求完成时不得清掉这个状态。
    state.loading = true;
    countNode.textContent = '读取中…';
    list.setAttribute('aria-busy', 'true');
    try {
      const data = await api('state');
      if (!current()) return;
      state.providers = data.providers || [];
      state.loaded = true;
      state.failed = false;
      showError('');
    } catch (error) {
      if (!current()) return;
      // 失败保留画面上最后一次成功的数据，只显示这次读取的错误。
      state.failed = true;
      showError(error.message);
    } finally {
      if (current()) {
        state.loading = false;
        render();
      }
    }
  }

  async function saveProvider(provider, patch) {
    showError('');
    const saved = await api('providers/save', payloadOf(provider, patch));
    await reload();
    return saved;
  }

  function findProvider(id) {
    return state.providers.find((row) => row.id === id) || null;
  }

  function cardOf(node) {
    const card = node?.closest?.('[data-pv-id]');
    return card ? {card, provider: findProvider(card.dataset.pvId)} : null;
  }

  function closeMenus(focusTarget = null) {
    container.querySelectorAll('.pv-menu').forEach((node) => (node.hidden = true));
    container.querySelectorAll('[data-pv-menu]').forEach((node) => node.setAttribute('aria-expanded', 'false'));
    if (focusTarget?.isConnected) focusTarget.focus({preventScroll: true});
  }

  function openMenu(trigger, edge = 'first') {
    closeMenus();
    const menu = trigger.closest('[data-pv-id]')?.querySelector('.pv-menu');
    if (!menu) return;
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    const items = [...menu.querySelectorAll('[role="menuitem"]')];
    (edge === 'last' ? items[items.length - 1] : items[0])?.focus({preventScroll: true});
  }

  function hideRevealedSecrets(root = container) {
    for (const button of root.querySelectorAll('[data-pv-key-reveal][aria-pressed="true"]')) {
      const cell = button.closest('[data-pv-key]');
      const code = cell?.querySelector('.pv-secret');
      const label = cell?.querySelector('span')?.textContent || '';
      if (code) {
        code.textContent = '';
        code.hidden = true;
      }
      if (cell) cell.querySelector('span')?.removeAttribute('hidden');
      button.textContent = '查看';
      button.setAttribute('aria-pressed', 'false');
      button.setAttribute('aria-label', `查看密钥 ${label}`);
      button.dataset.revealed = 'false';
      button.removeAttribute('title');
    }
  }

  // ---- 列表交互 ----

  container.addEventListener('input', (event) => {
    if (!event.target.matches('[data-pv-search]')) return;
    state.search = event.target.value;
    render();
  });

  container.addEventListener('change', async (event) => {
    if (event.target.matches('[data-pv-filter]')) {
      state.filter = event.target.value;
      render();
      return;
    }
    const providerToggle = event.target.closest('[data-pv-toggle]');
    if (providerToggle) {
      const found = cardOf(providerToggle);
      if (!found?.provider) return;
      providerToggle.disabled = true;
      try {
        await saveProvider(found.provider, {enabled: providerToggle.checked});
      } catch (error) {
        providerToggle.checked = !providerToggle.checked;
        showError(error.message);
      } finally {
        providerToggle.disabled = false;
      }
      return;
    }
    const modelKey = event.target.closest('[data-pv-model-key]');
    if (modelKey) {
      const found = cardOf(modelKey);
      const model = modelKey.closest('[data-pv-model]')?.dataset.pvModel;
      if (!found?.provider || !model) return;
      const settings = {...(found.provider.modelSettings || {})};
      const previousKey = found.provider.modelSettings?.[model]?.keyId || '';
      settings[model] = {...(settings[model] || {}), keyId: modelKey.value};
      modelKey.disabled = true;
      try {
        await saveProvider(found.provider, {modelSettings: settings});
      } catch (error) {
        modelKey.value = previousKey;
        showError(error.message);
      } finally {
        modelKey.disabled = false;
      }
    }
  });

  container.addEventListener('click', async (event) => {
    const addProvider = event.target.closest('[data-pv-add-provider]');
    if (addProvider) {
      openEditor(null);
      return;
    }
    const retry = event.target.closest('[data-pv-retry]');
    if (retry) {
      retry.disabled = true;
      void reload();
      return;
    }
    const clearFilters = event.target.closest('[data-pv-clear-filters]');
    if (clearFilters) {
      state.search = '';
      state.filter = 'all';
      const search = container.querySelector('[data-pv-search]');
      const filter = container.querySelector('[data-pv-filter]');
      if (search) search.value = '';
      if (filter) filter.value = 'all';
      render();
      search?.focus();
      return;
    }
    const menuTrigger = event.target.closest('[data-pv-menu]');
    if (menuTrigger) {
      if (menuTrigger.getAttribute('aria-expanded') === 'true') closeMenus(menuTrigger);
      else openMenu(menuTrigger, 'first');
      return;
    }
    if (!event.target.closest('.pv-menu')) closeMenus();

    const edit = event.target.closest('[data-pv-edit]');
    if (edit) {
      const found = cardOf(edit);
      const trigger = edit.closest('[data-pv-id]')?.querySelector('[data-pv-menu]');
      closeMenus(trigger);
      if (found?.provider) openEditor(found.provider);
      return;
    }

    const remove = event.target.closest('[data-pv-delete]');
    if (remove) {
      const found = cardOf(remove);
      if (!found?.provider) return;
      const provider = found.provider;
      closeMenus(found.card.querySelector('[data-pv-menu]'));
      const ok = await confirmModal({
        title: '删除供应商',
        description: `将删除「${provider.name}」及其 ${(provider.endpoints || []).length} 个地址、${provider.keyCount || 0} 个密钥、${(provider.models || []).length} 个模型配置。仍在使用的供应商无法删除。`,
        confirmLabel: '删除',
        danger: true,
      });
      if (!ok) return;
      try {
        await api('providers/delete', {id: provider.id});
        await reload();
      } catch (error) {
        showError(error.message);
      }
      return;
    }

    const opener = event.target.closest('[data-pv-model-open]');
    if (opener) {
      const row = opener.closest('[data-pv-model]');
      const card = row?.closest('.pv-card');
      const form = row?.querySelector('[data-pv-model-form]');
      const willOpen = form.hidden;
      card?.querySelectorAll('[data-pv-model-form]').forEach((node) => (node.hidden = true));
      card?.querySelectorAll('[data-pv-model-open]').forEach((node) => node.setAttribute('aria-expanded', 'false'));
      form.hidden = !willOpen;
      opener.setAttribute('aria-expanded', String(willOpen));
      if (willOpen) form.querySelector('[name="displayName"]').focus({preventScroll: true});
      return;
    }

    const cancel = event.target.closest('[data-pv-model-cancel]');
    if (cancel) {
      const row = cancel.closest('[data-pv-model]');
      row.querySelector('[data-pv-model-form]').hidden = true;
      const opener = row.querySelector('[data-pv-model-open]');
      opener?.setAttribute('aria-expanded', 'false');
      opener?.focus({preventScroll: true});
      return;
    }

    const modelToggle = event.target.closest('[data-pv-model-toggle]');
    if (modelToggle) {
      const found = cardOf(modelToggle);
      const model = modelToggle.closest('[data-pv-model]')?.dataset.pvModel;
      if (!found?.provider || !model) return;
      const settings = {...(found.provider.modelSettings || {})};
      settings[model] = {...(settings[model] || {}), enabled: modelToggle.checked};
      modelToggle.disabled = true;
      try {
        await saveProvider(found.provider, {modelSettings: settings});
      } catch (error) {
        modelToggle.checked = !modelToggle.checked;
        showError(error.message);
      } finally {
        modelToggle.disabled = false;
      }
      return;
    }

    const endpointRemove = event.target.closest('[data-pv-endpoint-remove]');
    if (endpointRemove) {
      const found = cardOf(endpointRemove);
      const url = endpointRemove.closest('[data-pv-endpoint]')?.dataset.pvEndpoint;
      if (!found?.provider || !url) return;
      endpointRemove.disabled = true;
      try {
        await saveProvider(found.provider, {endpoints: (found.provider.endpoints || []).filter((item) => item !== url)});
      } catch (error) {
        showError(error.message);
      } finally {
        endpointRemove.disabled = false;
      }
      return;
    }

    const keyReveal = event.target.closest('[data-pv-key-reveal]');
    if (keyReveal) {
      const found = cardOf(keyReveal);
      const keyId = keyReveal.closest('[data-pv-key]')?.dataset.pvKey;
      if (!found?.provider || !keyId) return;
      const cell = keyReveal.closest('li');
      const code = cell.querySelector('.pv-secret');
      const label = found.provider.keys?.find((key) => key.id === keyId)?.label || keyId;
      if (keyReveal.dataset.revealed === 'true') {
        code.textContent = '';
        code.hidden = true;
        cell.querySelector('span').hidden = false;
        keyReveal.textContent = '查看';
        keyReveal.dataset.revealed = 'false';
        keyReveal.setAttribute('aria-pressed', 'false');
        keyReveal.setAttribute('aria-label', `查看密钥 ${label}`);
        keyReveal.removeAttribute('title');
        return;
      }
      hideRevealedSecrets(found.card);
      keyReveal.disabled = true;
      try {
        const value = await api('providers/key', {id: found.provider.id, keyId});
        code.textContent = value.key || '';
        code.hidden = false;
        cell.querySelector('span').hidden = true;
        keyReveal.textContent = '隐藏';
        keyReveal.dataset.revealed = 'true';
        keyReveal.setAttribute('aria-pressed', 'true');
        keyReveal.setAttribute('aria-label', `隐藏密钥 ${label}`);
      } catch (error) {
        showError(error.message);
        keyReveal.textContent = '重试';
        keyReveal.setAttribute('aria-label', `重新读取密钥 ${label}`);
        keyReveal.title = error.message;
      } finally {
        keyReveal.disabled = false;
      }
      return;
    }

    const keyRemove = event.target.closest('[data-pv-key-remove]');
    if (keyRemove) {
      const found = cardOf(keyRemove);
      const keyId = keyRemove.closest('[data-pv-key]')?.dataset.pvKey;
      if (!found?.provider || !keyId) return;
      const label = found.provider.keys?.find((key) => key.id === keyId)?.label || keyId;
      const ok = await confirmModal({
        title: '删除密钥',
        description: `删除「${found.provider.name}」的「${label}」后，使用它的模型将无法请求。`,
        confirmLabel: '删除',
        danger: true,
      });
      if (!ok) return;
      // providers/save 用 keys 数组重建密钥表；不含 value 的条目保留原密文，
      // 不在列表里的 keyId 才会被真正删除。
      const kept = (found.provider.keys || []).filter((key) => key.id !== keyId).map((key) => ({id: key.id, label: key.label}));
      try {
        await api('providers/save', {...payloadOf(found.provider), keys: kept});
        await reload();
      } catch (error) {
        showError(error.message);
      }
    }
  });

  container.addEventListener('submit', async (event) => {
    const modelForm = event.target.closest('[data-pv-model-form]');
    if (modelForm) {
      event.preventDefault();
      const found = cardOf(modelForm);
      const model = modelForm.closest('[data-pv-model]')?.dataset.pvModel;
      if (!found?.provider || !model) return;
      const error = modelForm.querySelector('.pv-form-error');
      const submit = modelForm.querySelector('[type="submit"]');
      const contextWindow = Number(modelForm.elements.contextWindow.value);
      error.textContent = '';
      if (!Number.isInteger(contextWindow) || contextWindow < 4096 || contextWindow > 2000000) {
        error.textContent = '上下文范围为 4096–2000000';
        return;
      }
      const settings = {...(found.provider.modelSettings || {})};
      settings[model] = {
        ...(settings[model] || {}),
        displayName: modelForm.elements.displayName.value.trim(),
        contextWindow,
        keyId: modelForm.elements.keyId.value,
      };
      submit.disabled = true;
      try {
        await saveProvider(found.provider, {modelSettings: settings});
      } catch (failure) {
        error.textContent = failure.message;
      } finally {
        submit.disabled = false;
      }
      return;
    }

    const endpointForm = event.target.closest('[data-pv-endpoint-add]');
    if (endpointForm) {
      event.preventDefault();
      const found = cardOf(endpointForm);
      const url = endpointForm.elements.endpoint.value.trim();
      if (!found?.provider || !url) return;
      const endpoints = [...(found.provider.endpoints || [])];
      if (!endpoints.includes(url)) endpoints.push(url);
      const submit = endpointForm.querySelector('[type="submit"]');
      submit.disabled = true;
      try {
        await saveProvider(found.provider, {endpoints});
      } catch (failure) {
        showError(failure.message);
      } finally {
        submit.disabled = false;
      }
      return;
    }

    const keyForm = event.target.closest('[data-pv-key-add]');
    if (keyForm) {
      event.preventDefault();
      const found = cardOf(keyForm);
      const value = keyForm.elements.value.value.trim();
      if (!found?.provider || !value) return;
      const keys = (found.provider.keys || []).map((key) => ({id: key.id, label: key.label}));
      keys.push({id: 'k' + Date.now().toString(36), label: keyForm.elements.label.value.trim() || `密钥 ${keys.length + 1}`, value});
      const submit = keyForm.querySelector('[type="submit"]');
      submit.disabled = true;
      try {
        await api('providers/save', {...payloadOf(found.provider), keys});
        await reload();
      } catch (failure) {
        showError(failure.message);
      } finally {
        submit.disabled = false;
      }
    }
  });

  // Escape 关闭当前打开的菜单并把焦点还给触发器；没有菜单打开时不拦截，
  // 让外层（弹窗、页面）自己处理这个键。
  container.addEventListener('keydown', (event) => {
    if (event.defaultPrevented) return;
    const target = event.target?.closest ? event.target : null;
    if (!target) return;
    if (event.key === 'Escape') {
      const menu = [...container.querySelectorAll('.pv-menu')].find((node) => !node.hidden);
      if (menu) {
        const trigger = menu.closest('[data-pv-id]')?.querySelector('[data-pv-menu]');
        closeMenus(trigger);
        event.preventDefault();
        return;
      }
      const form = target.closest('[data-pv-model-form]');
      if (form && !form.hidden) {
        const row = form.closest('[data-pv-model]');
        form.hidden = true;
        const opener = row?.querySelector('[data-pv-model-open]');
        opener?.setAttribute('aria-expanded', 'false');
        opener?.focus({preventScroll: true});
        event.preventDefault();
      }
      return;
    }
    const openMenuEl = [...container.querySelectorAll('.pv-menu')].find((node) => !node.hidden);
    if (openMenuEl && openMenuEl.contains(target)) {
      const items = [...openMenuEl.querySelectorAll('[role="menuitem"]')];
      const index = items.indexOf(target);
      if (!items.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : event.key === 'ArrowDown'
            ? (index + 1 + items.length) % items.length
            : (index - 1 + items.length) % items.length;
      items[next]?.focus();
      return;
    }
    const trigger = target.closest('[data-pv-menu]');
    if (trigger && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      openMenu(trigger, event.key === 'ArrowUp' || event.key === 'End' ? 'last' : 'first');
    }
  });

  container.addEventListener('toggle', (event) => {
    if (event.target?.matches?.('.pv-extra') && !event.target.open) {
      hideRevealedSecrets(event.target.closest('[data-pv-id]') || container);
    }
  }, true);

  // 菜单在点击面板之外时收起；钩子挂在 document 上，仅在面板仍连接时处理。
  document.addEventListener('click', (event) => {
    if (!container.isConnected) return;
    if (!event.target.closest?.('[data-pv-menu],[data-pv-id]')) {
      const open = [...container.querySelectorAll('.pv-menu')].find((node) => !node.hidden);
      const focusTarget = open && open.contains(document.activeElement)
        ? open.closest('[data-pv-id]')?.querySelector('[data-pv-menu]')
        : null;
      closeMenus(focusTarget);
    }
  });

  // ---- 添加 / 编辑弹窗 ----

  function openEditor(saved) {
    if (dialog?.open) return;
    const selected = new Set(saved?.models || []);
    const settings = structuredClone(saved?.modelSettings || {});
    let discovered = [];
    let query = '';
    let saving = false;
    const controller = new AbortController();
    const node = document.createElement('dialog');
    dialog = node;
    node.className = 'pv-dialog';
    const titleId = `pv-dialog-title-${panelId}`;
    node.setAttribute('aria-labelledby', titleId);
    node.innerHTML = `<form>
      <header class="pv-dialog-head"><h2 id="${titleId}">${saved ? '编辑供应商' : '添加供应商'}</h2><button type="button" data-pv-close aria-label="关闭">✕</button></header>
      <div class="pv-dialog-body">
        <div class="pv-fields">
          <label>名称<input name="name" required maxlength="100" placeholder="例如 HC" value="${esc(saved?.name || '')}"></label>
          <label>API 地址<input name="baseUrl" type="url" required placeholder="https://api.example.com/v1" value="${esc(saved?.baseUrl || '')}"></label>
          <label>API 密钥<span class="pv-secret-field"><input name="apiKey" type="text" class="secret-mask" autocomplete="off" spellcheck="false" placeholder="${saved?.hasKey ? '留空保留已保存密钥' : '粘贴 API 密钥'}"><button type="button" data-pv-reveal aria-pressed="false">显示</button></span></label>
          <label class="pv-check"><input name="enabled" type="checkbox" ${!saved || saved.enabled ? 'checked' : ''}>启用此供应商</label>
        </div>
        <section class="pv-dialog-models">
          <header><h3>模型 <small data-pv-selected-count></small></h3><button type="button" data-pv-discover>拉取模型</button></header>
          <p class="pv-discovery" data-pv-discovery role="status"></p>
          <div class="pv-search-row"><input type="search" data-pv-model-search aria-label="搜索可选模型" placeholder="搜索模型 ID 或显示名" autocomplete="off" spellcheck="false"><button type="button" data-pv-select-visible>全选筛选结果</button></div>
          <div class="pv-discovered" data-pv-discovered></div>
          <details class="pv-manual"><summary>手动添加模型</summary><textarea data-pv-manual rows="3" aria-label="手动添加模型 ID" placeholder="每行一个模型 ID，也可用逗号分隔"></textarea><button type="button" data-pv-add-models>添加</button></details>
          <div class="pv-selected" data-pv-selected></div>
        </section>
      </div>
      <footer><span class="pv-form-error" data-pv-feedback role="alert"></span><button type="button" data-pv-close>取消</button><button type="submit" data-pv-save>保存配置</button></footer>
    </form>`;

    const form = node.querySelector('form');
    const feedback = node.querySelector('[data-pv-feedback]');
    const matches = (id) => [id, settings[id]?.displayName || ''].join(' ').toLowerCase().includes(query.toLowerCase());

    function renderModels() {
      node.querySelector('[data-pv-selected-count]').textContent = selected.size ? `${selected.size} 个已选` : '未选';
      const shown = discovered.filter(matches);
      const results = node.querySelector('[data-pv-discovered]');
      results.innerHTML = shown.slice(0, 100).map((id) => `<label><input type="checkbox" data-pv-model-choice="${esc(id)}" ${selected.has(id) ? 'checked' : ''}><span title="${esc(id)}">${esc(id)}</span></label>`).join('');
      if (shown.length > 100) results.insertAdjacentHTML('beforeend', '<p class="pv-hint">显示前 100 项，输入关键词缩小范围</p>');
      const parent = node.querySelector('[data-pv-selected]');
      for (const row of [...parent.children]) if (!selected.has(row.dataset.model)) row.remove();
      for (const id of selected) {
        if ([...parent.children].some((row) => row.dataset.model === id)) continue;
        const row = document.createElement('article');
        row.className = 'pv-selected-model';
        row.dataset.model = id;
        const setting = settings[id] || {};
        row.innerHTML = `<div class="pv-pick-head"><strong title="${esc(id)}">${esc(id)}</strong><input data-pv-name maxlength="160" value="${esc(setting.displayName || '')}" placeholder="显示名称（留空用 ID）" aria-label="${esc(id)} 显示名称"><label class="pv-check"><input type="checkbox" data-pv-enabled ${setting.enabled !== false ? 'checked' : ''}>显示</label><details><summary>上下文</summary><label>Token 数<input type="number" min="4096" max="2000000" step="1" data-pv-context value="${esc(setting.contextWindow || saved?.contextWindow || 272000)}"></label></details><button type="button" data-pv-remove aria-label="移除 ${esc(id)}">移除</button></div>`;
        parent.append(row);
      }
      for (const row of parent.children) row.hidden = !matches(row.dataset.model);
    }

    function collect() {
      for (const row of node.querySelector('[data-pv-selected]').children) {
        const id = row.dataset.model;
        settings[id] = {
          ...settings[id],
          displayName: row.querySelector('[data-pv-name]').value.trim(),
          contextWindow: Number(row.querySelector('[data-pv-context]').value),
          enabled: row.querySelector('[data-pv-enabled]').checked,
        };
      }
    }

    node.addEventListener('input', (event) => {
      if (event.target.matches('[data-pv-model-search]')) {
        query = event.target.value;
        renderModels();
      } else if (event.target.matches('[name="apiKey"]')) {
        delete event.target.dataset.fetched;
      } else if (event.target.closest('.pv-selected-model')) {
        collect();
      }
    });

    node.addEventListener('click', async (event) => {
      const target = event.target.closest('button,input');
      if (!target) return;
      if (target.hasAttribute('data-pv-close')) {
        if (!saving) node.close();
        return;
      }
      if (target.hasAttribute('data-pv-reveal')) {
        const input = form.elements.apiKey;
        if (input.classList.contains('revealed')) {
          input.classList.remove('revealed');
          if (input.dataset.fetched === '1') {
            input.value = '';
            delete input.dataset.fetched;
          }
          target.textContent = '显示';
          target.setAttribute('aria-pressed', 'false');
          return;
        }
        if (!input.value && saved?.id) {
          target.disabled = true;
          try {
            const value = await api('providers/key', {id: saved.id});
            input.value = String(value?.key || '');
            input.dataset.fetched = '1';
          } catch (error) {
            target.textContent = '重试读取';
            target.title = error.message;
            return;
          } finally {
            target.disabled = false;
          }
        }
        input.classList.add('revealed');
        target.textContent = '隐藏';
        target.setAttribute('aria-pressed', 'true');
        return;
      }
      if (target.dataset.pvModelChoice !== undefined) {
        collect();
        if (target.checked) selected.add(target.dataset.pvModelChoice);
        else selected.delete(target.dataset.pvModelChoice);
        renderModels();
        return;
      }
      if (target.hasAttribute('data-pv-remove')) {
        collect();
        selected.delete(target.closest('[data-model]').dataset.model);
        renderModels();
        return;
      }
      if (target.hasAttribute('data-pv-select-visible')) {
        collect();
        discovered.filter(matches).forEach((id) => selected.add(id));
        renderModels();
        return;
      }
      if (target.hasAttribute('data-pv-add-models')) {
        collect();
        for (const id of node.querySelector('[data-pv-manual]').value.split(/[\n,，]/).map((value) => value.trim()).filter(Boolean)) selected.add(id);
        node.querySelector('[data-pv-manual]').value = '';
        renderModels();
        return;
      }
      if (target.hasAttribute('data-pv-discover')) {
        target.disabled = true;
        target.setAttribute('aria-busy', 'true');
        const status = node.querySelector('[data-pv-discovery]');
        const address = form.elements.baseUrl.value;
        const key = form.elements.apiKey.value;
        status.classList.remove('is-error');
        status.textContent = '正在读取模型列表…';
        try {
          const value = await api('providers/discover', {id: saved?.id, baseUrl: address, apiKey: key}, controller.signal);
          if (!node.open) return;
          if (address !== form.elements.baseUrl.value || key !== form.elements.apiKey.value) {
            status.textContent = '地址或密钥已更改，重新拉取模型';
            return;
          }
          collect();
          discovered = value.models || [];
          renderModels();
          status.textContent = `发现 ${discovered.length} 个模型，勾选后加入配置${value.truncated ? ' · 列表已截取前 500 项' : ''}`;
        } catch (error) {
          if (error.name !== 'AbortError') {
            status.classList.add('is-error');
            status.textContent = error.message;
          }
        } finally {
          target.disabled = false;
          target.removeAttribute('aria-busy');
        }
      }
    });

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (saving) return;
      collect();
      feedback.textContent = '';
      if (!selected.size) {
        feedback.textContent = '请拉取或手动添加至少一个模型';
        return;
      }
      const baseUrl = form.elements.baseUrl.value;
      const apiKey = form.elements.apiKey.value;
      const endpoints = saved?.endpoints?.length
        ? (baseUrl !== saved.baseUrl ? [baseUrl, ...saved.endpoints.slice(1)] : saved.endpoints)
        : undefined;
      saving = true;
      node.querySelector('[data-pv-save]').disabled = true;
      try {
        await api('providers/save', {
          id: saved?.id,
          name: form.elements.name.value,
          baseUrl,
          ...(endpoints ? {endpoints} : {}),
          ...(apiKey ? {apiKey} : {}),
          enabled: form.elements.enabled.checked,
          contextWindow: saved?.contextWindow || 272000,
          models: [...selected],
          modelSettings: Object.fromEntries([...selected].map((id) => [id, settings[id] || {}])),
        }, controller.signal);
        node.close();
        await reload();
      } catch (error) {
        if (error.name !== 'AbortError') feedback.textContent = error.message;
      } finally {
        saving = false;
        if (node.isConnected) node.querySelector('[data-pv-save]').disabled = false;
      }
    });

    node.addEventListener('cancel', (event) => {
      if (saving) event.preventDefault();
    });
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      presetObserver.disconnect();
      controller.abort();
      form.reset();
      node.remove();
      if (dialog === node) dialog = null;
    };
    // 桌面端内置浏览器（Electron 44）关闭 dialog 只派发 toggle，不派发
    // close；只听 close 会留下已关闭的节点和未中断的模型发现请求。
    node.addEventListener('close', cleanup, {once: true});
    node.addEventListener('toggle', (event) => {
      if (event.newState === 'closed') cleanup();
    });
    renderModels();
    // 常用地址预设条由 endpoint-presets.js 异步注入（它在订阅路由后插入），
    // 这里创建弹窗时还读不到。用 MutationObserver 等它出现再挂展开开关：
    // 20 多个 chip 全铺开要占三行，把名称/地址/密钥拆散，默认只留两行。
    const attachPresetToggle = () => {
      const presets = form.querySelector('.ep-presets');
      if (!presets || form.querySelector('.ep-presets-toggle')) return;
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'ep-presets-toggle';
      toggle.textContent = '全部常用地址';
      toggle.setAttribute('aria-expanded', 'false');
      toggle.addEventListener('click', () => {
        const open = !presets.classList.contains('is-open');
        presets.classList.toggle('is-open', open);
        toggle.textContent = open ? '收起常用地址' : '全部常用地址';
        toggle.setAttribute('aria-expanded', String(open));
      });
      presets.after(toggle);
    };
    attachPresetToggle();
    const presetObserver = new MutationObserver(attachPresetToggle);
    presetObserver.observe(form, {childList: true, subtree: true});
    document.body.append(node);
    node.showModal();
    form.elements.name.focus({preventScroll: true});
  }

  const instance = {reload, openEditor, container, get providers() { return state.providers; }};
  livePanel = instance;
  void reload();
  return instance;
}

// 「添加供应商」按钮在面板外（面板标题行），由这里统一接管。
// 页面上同时只可能有一个可见面板，记住最后挂载的那个即可。
document.addEventListener('click', (event) => {
  const target = event.target.closest?.('[data-action="add-provider"]');
  if (!target) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (livePanel?.container?.isConnected) livePanel.openEditor(null);
}, true);
