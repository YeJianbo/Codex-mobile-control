import { api, subscribeRouteMount } from './console-management-client.js';
// 一键填入常用中转地址：省掉手敲 URL。
const PRESETS = [
  { name: 'DeepSeek 官方', url: 'https://api.deepseek.com/v1', models: 'deepseek-chat,deepseek-reasoner' },
  { name: 'ECNU 校园', url: 'https://chat.ecnu.edu.cn/open/api/anthropic', models: 'ecnu-max,ecnu-plus' },
  { name: 'OpenAI 官方', url: 'https://api.openai.com/v1', models: 'gpt-5.1,gpt-5.1-mini' },
  { name: 'Anthropic 官方', url: 'https://api.anthropic.com', models: 'claude-sonnet-4-5,claude-haiku-4-5' },
  { name: 'OpenRouter', url: 'https://openrouter.ai/api/v1', models: '' },
  { name: 'SiliconFlow', url: 'https://api.siliconflow.cn/v1', models: '' },
  { name: 'Gemini', url: 'https://generativelanguage.googleapis.com/v1beta/openai', models: 'gemini-2.5-pro,gemini-2.5-flash' },
];

let used = [];


async function loadUsed() {
  try {
    const state = await api('state');
    const seen = new Map();
    for (const provider of state.providers || []) {
      const url = (provider.endpoints?.[0] || provider.baseUrl || '').replace(/\/+$/, '');
      if (url && !seen.has(url)) seen.set(url, provider.name || url);
    }
    used = [...seen].map(([url, name]) => ({ url, name }));
  } catch {}
}

function apply(bar, chip) {
  const form = bar.closest('form');
  const urlInput = form?.querySelector('input[name=baseUrl]');
  const nameInput = form?.querySelector('input[name=name]');
  const modelsInput = form?.querySelector('textarea');
  if (!urlInput) return;
  urlInput.value = chip.dataset.url;
  urlInput.dispatchEvent(new Event('input', { bubbles: true }));
  urlInput.dispatchEvent(new Event('change', { bubbles: true }));
  if (nameInput && !nameInput.value.trim()) {
    nameInput.value = chip.dataset.name;
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
  }
  if (modelsInput && !modelsInput.value.trim() && chip.dataset.models) {
    modelsInput.value = chip.dataset.models.split(',').join('\n');
    modelsInput.dispatchEvent(new Event('input', { bubbles: true }));
  }
  for (const item of bar.querySelectorAll('.ep-chip')) item.classList.toggle('is-on', item === chip);
}

function mount() {
  for (const dialog of document.querySelectorAll('dialog[open]')) {
    if (dialog.dataset.presetsBound) continue;
    if (/编辑/.test((dialog.querySelector('h2, .modal-head h2, strong') || {}).textContent || '')) { dialog.dataset.presetsBound = '1'; continue; }
    const urlInput = dialog.querySelector('input[name=baseUrl]');
    if (!urlInput) continue;
    dialog.dataset.presetsBound = '1';
    const anchor = urlInput.closest('label') || urlInput;
    const bar = document.createElement('div');
    bar.className = 'ep-presets';
    bar.innerHTML = '<span class="ep-label">常用地址</span>';
    for (const preset of PRESETS) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'ep-chip';
      chip.textContent = preset.name;
      chip.title = preset.url;
      chip.dataset.url = preset.url;
      chip.dataset.name = preset.name;
      chip.dataset.models = preset.models || '';
      bar.append(chip);
    }
    for (const item of used) {
      if (PRESETS.some((p) => p.url === item.url)) continue;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'ep-chip is-used';
      chip.textContent = item.name;
      chip.title = item.url;
      chip.dataset.url = item.url;
      chip.dataset.name = item.name;
      bar.append(chip);
    }
    bar.addEventListener('click', (event) => {
      const chip = event.target.closest('.ep-chip');
      if (chip) apply(bar, chip);
    });
    anchor.before(bar);
  }
}

subscribeRouteMount(mount);
const modalEl = document.getElementById('modal');
if (modalEl) {
  new MutationObserver(mount).observe(modalEl, { attributes: true, attributeFilter: ['open'] });
}
loadUsed().then(mount);
