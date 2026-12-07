// Harness 生命周期启停：归属 #harnesses 运行状态页（不再误放在额度中心）。
// 关闭某 Harness 后网关将停止其会话同步、额度采样与作用域内子进程。
import { api, currentHashParts, esc, subscribeRouteMount } from './console-management-client.js';

const LABELS = {
  codex: 'Codex',
  claude: 'Claude Code',
  antigravity: 'Antigravity',
  grok: 'Grok Build',
  deepseek: 'DeepSeek Harness',
  hermes: 'Hermes',
  opencode: 'OpenCode',
  zcode: 'ZCode',
  pi: 'Pi',
  commandcode: 'Command Code',
  acp: '自定义 ACP',
};

let panel = null;
let state = null;
let loading = false;
let tried = false;
let busy = '';
let note = '';
let noteTone = 'error';
let expanded = true;

function mountPoint() {
  const main = document.querySelector('main');
  if (!main) return null;
  let host = main.querySelector('[data-harness-switches]');
  const health = main.querySelector('[data-harness-health]');
  if (!host) {
    host = document.createElement('section');
    host.className = 'panel hs-panel';
    host.dataset.harnessSwitches = '1';
  }
  if (health && health.parentElement === main) {
    if (health.nextElementSibling !== host) health.after(host);
  } else if (main.lastElementChild !== host) {
    main.append(host);
  }
  return host;
}

function render() {
  const host = mountPoint();
  if (!host) return;
  if (host !== panel) {
    panel = host;
    host.addEventListener('change', (event) => {
      const input = event.target.closest?.('input[data-harness-toggle]');
      if (!input) return;
      void toggle(input.dataset.harnessToggle, input.checked, input);
    });
    host.addEventListener('toggle', (event) => {
      if (event.target?.classList?.contains('hs-details')) {
        expanded = !!event.target.open;
      }
    }, true);
  }

  const list = state || [];
  const rows = list.map((row) => {
    const id = `hs-${row.agent}`;
    const disabled = busy === row.agent || row.protected;
    return `<label class="hs-row" for="${esc(id)}">
      <input id="${esc(id)}" type="checkbox" role="switch" data-harness-toggle="${esc(row.agent)}" ${row.enabled ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
      <span class="hs-name">${esc(LABELS[row.agent] || row.agent)}</span>
      <span class="hs-state">${row.enabled ? '运行中' : '已关闭'}${row.protected ? ' · 受保护' : ''}</span>
    </label>`;
  }).join('');

  const activeCount = list.filter((r) => r.enabled).length;
  const summaryMeta = list.length ? `${activeCount}/${list.length} 已开启` : '读取中…';
  const markup = `<details class="hs-details" ${expanded ? 'open' : ''}>
    <summary class="hs-summary"><span>后台同步与采样开关</span><span class="hs-summary-meta">${esc(summaryMeta)}</span></summary>
    <p class="hs-sub">控制网关是否同步对应应用的会话与额度采样；升级或卸载外部应用前可先关闭以释放关联进程。</p>
    <div class="hs-list">${rows || '<p class="muted">正在读取开关状态…</p>'}</div>
    ${note ? `<p class="hs-note" role="status" aria-live="polite">${esc(note)}</p>` : ''}
  </details>`;

  if (host._hsMarkup !== markup) {
    host._hsMarkup = markup;
    host.innerHTML = markup;
  }
}

async function load() {
  if (loading) return;
  loading = true;
  tried = true;
  try {
    const value = await api('settings/harnesses');
    state = value.harnesses || [];
    note = '';
  } catch (error) {
    note = `开关读取失败：${error.message}`;
  } finally {
    loading = false;
  }
  render();
}

async function toggle(agent, enabled, input) {
  if (!agent || busy) return;
  busy = agent;
  note = '';
  input.disabled = true;
  render();
  try {
    const value = await api('settings/harnesses', { agent, enabled });
    state = value.harnesses || state;
  } catch (error) {
    note = error.message;
  } finally {
    busy = '';
    render();
  }
}

function mount() {
  const { route } = currentHashParts();
  if (route !== 'harnesses') return;
  if (!tried && !loading) void load();
  else render();
}

subscribeRouteMount(mount);
