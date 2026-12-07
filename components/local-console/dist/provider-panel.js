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

// 与 app.js 里的品牌解析保持同一顺序：ecnu 的别名先于 deepseek/qwen，
// 因为 ecnu-plus 跑在 Qwen、ecnu-max 跑在 DeepSeek 上。
function brandOf(model) {
  const text = String(model || '').toLowerCase();
  const tail = text.split('::').at(-1).split('/').at(-1);
  if (/(^|[/:"])ecnu(?:-plus|-max)?($|[/"])/.test(text)) return 'ecnu';
  if (tail === 'ecnu-plus' || text.includes('qwen')) return 'qwen';
  if (tail === 'ecnu-max' || text.includes('deepseek')) return 'deepseek';
  if (text.includes('hermes')) return 'hermes';
  if (text.includes('gpt') || text.includes('openai') || text.includes('codex')) return 'openai';
  if (text.includes('claude')) return 'claude';
  if (text.includes('gemini') || text.includes('gemma')) return 'gemini';
  if (text.includes('grok')) return 'grok';
  if (text.includes('glm')) return 'glm';
  if (/^hy[0-9]/.test(tail) || text.includes('hunyuan')) return 'hy';
  if (text.includes('longcat')) return 'longcat';
  if (text.includes('muse')) return 'muse';
  if (text.includes('minimax')) return 'minimax';
  if (text.includes('nemotron')) return 'nvidia';
  if (text.includes('mimo')) return 'xiaomi';
  if (text.includes('moonshot')) return 'moonshot';
  if (text.includes('step-')) return 'step';
  if (text.startsWith('pi-') || text.endsWith('::pi')) return 'pi';
  return '';
}

function accentOf(provider) {
  const counts = new Map();
  for (const model of provider.models || []) {
    const key = brandOf(model);
    if (key) counts.set(key, (counts.get(key) || 0) + 1);
  }
  let best = '';
  let bestCount = 0;
  for (const [key, count] of counts) {
    if (count > bestCount) {
      best = key;
      bestCount = count;
    }
  }
  return BRANDS[best] ? {key: best, ...BRANDS[best]} : {key: 'relay', label: '中转', color: '#7b8a80'};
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
  return `<article class="pv-card ${provider.enabled ? '' : 'is-off'}" data-pv-id="${esc(provider.id)}" data-brand="${esc(brand.key)}">
    <header class="pv-head">
      <span class="pv-mark" aria-hidden="true">${esc(String(provider.name || '?').slice(0, 2))}</span>
      <div class="pv-id"><h3>${esc(provider.name)}</h3><p class="pv-url" title="${esc(provider.baseUrl)}">${esc(hostOf(provider.baseUrl))}</p></div>
      <span class="pv-brand" title="主要模型来自 ${esc(brand.label)}">${esc(brand.label)}</span>
      <span class="pv-stat" title="${models.length} 个模型，${onCount} 个可用">${open}/${models.length} 模型</span>
      <span class="pv-state ${status[0]}">${status[1]}</span>
      <label class="pv-switch" title="${provider.enabled ? '停用此供应商' : '启用此供应商'}"><input type="checkbox" data-pv-toggle ${provider.enabled ? 'checked' : ''}><span></span></label>
      <button type="button" class="pv-more" data-pv-menu aria-haspopup="true" aria-expanded="false" aria-label="${esc(provider.name)} 更多操作">⋯</button>
      <div class="pv-menu" hidden><button type="button" data-pv-edit>编辑供应商</button><button type="button" class="is-danger" data-pv-delete>删除供应商</button></div>
    </header>
    <ul class="pv-models">${models.map((model) => modelRowHtml(provider, model)).join('')}</ul>
    <details class="pv-extra"><summary>地址与密钥<small>${(provider.endpoints || []).length} 个地址 · ${provider.keyCount || 0} 个密钥</small></summary>
      <div class="pv-extra-body">
        <section><h4>请求地址</h4><ul>${(provider.endpoints || []).map((url) => `<li data-pv-endpoint="${esc(url)}"><code title="${esc(url)}">${esc(url)}</code>${(provider.endpoints || []).length > 1 ? '<button type="button" data-pv-endpoint-remove>移除</button>' : ''}</li>`).join('')}</ul>
          <form data-pv-endpoint-add><input name="endpoint" type="url" placeholder="https://api.example.com/v1" required><button type="submit">添加地址</button></form></section>
        <section><h4>密钥</h4><ul>${(provider.keys || []).map((key) => `<li data-pv-key="${esc(key.id)}"><span>${esc(key.label)}</span><code class="pv-secret" hidden></code><button type="button" data-pv-key-reveal>查看</button><button type="button" data-pv-key-remove>删除</button></li>`).join('')}</ul>
          <form data-pv-key-add><input name="label" maxlength="40" placeholder="名称（可选）" autocomplete="off"><input name="value" type="text" class="secret-mask" placeholder="API Key" autocomplete="off" spellcheck="false" required><button type="submit">添加密钥</button></form></section>
      </div>
    </details>
  </article>`;
}

function modelRowHtml(provider, model) {
  const settings = provider.modelSettings?.[model] || {};
  const on = modelOn(provider, model);
  const alias = settings.displayName && settings.displayName !== model ? settings.displayName : '';
  const context = settings.contextWindow || provider.contextWindow;
  return `<li class="pv-model ${on ? '' : 'is-off'}" data-pv-model="${esc(model)}">
    <button type="button" class="pv-model-open" data-pv-model-open aria-expanded="false" aria-label="编辑 ${esc(model)}">
      <span class="pv-model-name" title="${esc(model)}">${esc(model)}</span>
      ${alias ? `<span class="pv-model-alias" title="${esc(alias)}">${esc(alias)}</span>` : ''}
    </button>
    <span class="pv-ctx" title="上下文窗口 ${esc(context)}">${capacity(context)}</span>
    <label class="pv-key" title="此模型使用的密钥"><select data-pv-model-key aria-label="${esc(model)} 使用的密钥"><option value="">自动</option>${(provider.keys || []).map((key) => `<option value="${esc(key.id)}" ${settings.keyId === key.id ? 'selected' : ''}>${esc(key.label)}</option>`).join('')}</select></label>
    <label class="pv-switch pv-switch-sm" title="${on ? '停用此模型' : '启用此模型'}"><input type="checkbox" data-pv-model-toggle ${on ? 'checked' : ''}><span></span></label>
    <form class="pv-model-form" hidden data-pv-model-form>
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
  const state = {providers: [], search: '', filter: 'all', error: '', loading: true};
  let dialog = null;

  container.innerHTML = `<div class="pv-toolbar">
      <input type="search" data-pv-search aria-label="搜索供应商" placeholder="搜索供应商、地址或模型">
      <select data-pv-filter aria-label="供应商状态"><option value="all">全部状态</option><option value="on">已启用</option><option value="off">未启用</option><option value="error">缺密钥</option></select>
      <span class="pv-count" data-pv-count role="status"></span>
    </div>
    <p class="pv-error" data-pv-error role="alert" hidden></p>
    <div class="pv-list" data-pv-list><p class="pv-empty" role="status">正在读取供应商…</p></div>`;

  const list = container.querySelector('[data-pv-list]');
  const errorNode = container.querySelector('[data-pv-error]');
  const countNode = container.querySelector('[data-pv-count]');

  function showError(message) {
    errorNode.hidden = !message;
    errorNode.textContent = message || '';
  }

  function visibleProviders() {
    const query = state.search.trim().toLowerCase();
    return state.providers.filter((provider) => {
      if (state.filter === 'on' && !ready(provider)) return false;
      if (state.filter === 'off' && provider.enabled) return false;
      if (state.filter === 'error' && provider.hasKey) return false;
      if (!query) return true;
      return [provider.name, provider.baseUrl, ...(provider.models || [])].join(' ').toLowerCase().includes(query);
    });
  }

  function render() {
    if (!container.isConnected) return;
    const rows = visibleProviders();
    const total = state.providers.length;
    const usable = state.providers.filter(ready).length;
    countNode.textContent = state.loading ? '读取中…' : `${total} 家 · ${usable} 家可用`;
    list.setAttribute('aria-busy', String(state.loading));
    if (!rows.length) {
      list.innerHTML = `<p class="pv-empty">${total ? '没有匹配的供应商' : '还没有供应商，点右上角「添加供应商」开始。'}</p>`;
      return;
    }
    list.innerHTML = rows.map(cardHtml).join('');
  }

  async function reload() {
    const mine = state.providers;
    try {
      const data = await api('state');
      // 一次请求期间可能已经又触发了一次 reload，后到的旧结果直接丢弃。
      if (!container.isConnected) return;
      state.providers = data.providers || [];
      state.error = '';
      showError('');
    } catch (error) {
      if (!container.isConnected) return;
      state.providers = mine;
      showError(error.message);
    } finally {
      state.loading = false;
      render();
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
      settings[model] = {...(settings[model] || {}), keyId: modelKey.value};
      modelKey.disabled = true;
      try {
        await saveProvider(found.provider, {modelSettings: settings});
      } catch (error) {
        showError(error.message);
      } finally {
        modelKey.disabled = false;
      }
    }
  });

  container.addEventListener('click', async (event) => {
    const menuTrigger = event.target.closest('[data-pv-menu]');
    if (menuTrigger) {
      const menu = menuTrigger.parentElement.querySelector('.pv-menu');
      const willOpen = menu.hidden;
      container.querySelectorAll('.pv-menu').forEach((node) => (node.hidden = true));
      container.querySelectorAll('[data-pv-menu]').forEach((node) => node.setAttribute('aria-expanded', 'false'));
      menu.hidden = !willOpen;
      menuTrigger.setAttribute('aria-expanded', String(willOpen));
      return;
    }
    if (!event.target.closest('.pv-menu')) {
      container.querySelectorAll('.pv-menu').forEach((node) => (node.hidden = true));
      container.querySelectorAll('[data-pv-menu]').forEach((node) => node.setAttribute('aria-expanded', 'false'));
    }

    const edit = event.target.closest('[data-pv-edit]');
    if (edit) {
      const found = cardOf(edit);
      if (found?.provider) openEditor(found.provider);
      return;
    }

    const remove = event.target.closest('[data-pv-delete]');
    if (remove) {
      const found = cardOf(remove);
      if (!found?.provider) return;
      const provider = found.provider;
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
      row.querySelector('[data-pv-model-open]')?.setAttribute('aria-expanded', 'false');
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
      if (keyReveal.dataset.revealed === 'true') {
        code.hidden = true;
        cell.querySelector('span').hidden = false;
        keyReveal.textContent = '查看';
        keyReveal.dataset.revealed = 'false';
        return;
      }
      keyReveal.disabled = true;
      try {
        const value = await api('providers/key', {id: found.provider.id, keyId});
        code.textContent = value.key || '';
        code.hidden = false;
        cell.querySelector('span').hidden = true;
        keyReveal.textContent = '隐藏';
        keyReveal.dataset.revealed = 'true';
      } catch (error) {
        showError(error.message);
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

  // 菜单在点击面板之外时收起。
  document.addEventListener('click', (event) => {
    if (!event.target.closest?.('[data-pv-menu],[data-pv-id]')) {
      container.querySelectorAll('.pv-menu').forEach((node) => (node.hidden = true));
      container.querySelectorAll('[data-pv-menu]').forEach((node) => node.setAttribute('aria-expanded', 'false'));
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
    node.innerHTML = `<form>
      <header class="pv-dialog-head"><div><h2>${saved ? '编辑供应商' : '添加供应商'}</h2><p>地址、密钥与模型</p></div><button type="button" data-pv-close aria-label="关闭">✕</button></header>
      <div class="pv-dialog-body">
        <div class="pv-fields">
          <label>名称<input name="name" required maxlength="100" placeholder="例如 HC" value="${esc(saved?.name || '')}"></label>
          <label>API 地址<input name="baseUrl" type="url" required placeholder="https://api.example.com/v1" value="${esc(saved?.baseUrl || '')}"></label>
          <label>API 密钥<span class="pv-secret-field"><input name="apiKey" type="text" class="secret-mask" autocomplete="off" spellcheck="false" placeholder="${saved?.hasKey ? '留空保留已保存密钥' : '粘贴 API 密钥'}"><button type="button" data-pv-reveal>显示</button></span></label>
          <label class="pv-check"><input name="enabled" type="checkbox" ${!saved || saved.enabled ? 'checked' : ''}>启用此供应商</label>
        </div>
        <section class="pv-dialog-models">
          <header><h3>模型 <small data-pv-selected-count></small></h3><button type="button" data-pv-discover>拉取模型</button></header>
          <p class="pv-discovery" data-pv-discovery role="status"></p>
          <div class="pv-search-row"><input type="search" data-pv-model-search aria-label="搜索可选模型" placeholder="搜索模型 ID 或显示名"><button type="button" data-pv-select-visible>全选筛选结果</button></div>
          <div class="pv-discovered" data-pv-discovered></div>
          <details class="pv-manual"><summary>手动添加模型</summary><textarea data-pv-manual rows="3" placeholder="每行一个模型 ID，也可用逗号分隔"></textarea><button type="button" data-pv-add-models>添加</button></details>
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
      results.innerHTML = shown.slice(0, 100).map((id) => `<label><input type="checkbox" data-pv-model-choice="${esc(id)}" ${selected.has(id) ? 'checked' : ''}><span>${esc(id)}</span></label>`).join('');
      if (shown.length > 100) results.insertAdjacentHTML('beforeend', '<p class="pv-hint">显示前 100 项，输入关键词缩小范围</p>');
      const parent = node.querySelector('[data-pv-selected]');
      for (const row of [...parent.children]) if (!selected.has(row.dataset.model)) row.remove();
      for (const id of selected) {
        if ([...parent.children].some((row) => row.dataset.model === id)) continue;
        const row = document.createElement('article');
        row.className = 'pv-selected-model';
        row.dataset.model = id;
        const setting = settings[id] || {};
        row.innerHTML = `<div><strong>${esc(id)}</strong><button type="button" data-pv-remove>移除</button></div>
          <label>显示名称<input data-pv-name value="${esc(setting.displayName || '')}" placeholder="${esc(id)}"></label>
          <details><summary>更多设置</summary><label>上下文窗口<input type="number" min="4096" max="2000000" step="1" data-pv-context value="${esc(setting.contextWindow || saved?.contextWindow || 272000)}"></label><label class="pv-check"><input type="checkbox" data-pv-enabled ${setting.enabled !== false ? 'checked' : ''}>在模型列表中显示</label></details>`;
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
        if (input.classList.contains('is-revealed')) {
          input.classList.remove('is-revealed');
          target.textContent = '显示';
          return;
        }
        if (!input.value && saved?.id) {
          try {
            const value = await api('providers/key', {id: saved.id});
            input.value = String(value?.key || '');
          } catch {
            target.textContent = '读取失败';
            return;
          }
        }
        input.classList.add('is-revealed');
        target.textContent = '隐藏';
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
        const status = node.querySelector('[data-pv-discovery]');
        const address = form.elements.baseUrl.value;
        const key = form.elements.apiKey.value;
        status.textContent = '正在读取模型列表…';
        try {
          const value = await api('providers/discover', {id: saved?.id, baseUrl: address, apiKey: key}, controller.signal);
          if (!node.open || address !== form.elements.baseUrl.value || key !== form.elements.apiKey.value) return;
          collect();
          discovered = value.models || [];
          renderModels();
          status.textContent = `发现 ${discovered.length} 个模型，勾选后加入配置${value.truncated ? ' · 列表已截取前 500 项' : ''}`;
        } catch (error) {
          if (error.name !== 'AbortError') status.textContent = error.message;
        } finally {
          target.disabled = false;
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
    document.body.append(node);
    node.showModal();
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
