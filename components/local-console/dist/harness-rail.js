// Harness 切换条：顶部只显示图标，选中哪个就只显示哪个 harness 的配置区。
import {api, subscribeRouteMount} from './console-management-client.js';
import {serviceIcon} from './service-icons.js';

const LABELS = {codex: 'Codex', claude: 'Claude Code', 'claude-desktop': 'Claude Desktop', deepseek: 'DeepSeek Harness', opencode: 'OpenCode', hermes: 'Hermes', gemini: 'Gemini CLI', 'grok build': 'Grok Build', pi: 'Pi'};
const HARNESS_KEY = {codex: 'codex', claude: 'claude', 'claude-desktop': 'claude-desktop', deepseek: 'deepseek', opencode: 'opencode', hermes: 'hermes', gemini: 'gemini', 'grok build': 'grokbuild', pi: 'pi'};
const ACCOUNT_KEY = {codex: ['codex'], claude: ['claude'], 'claude-desktop': ['claude-desktop', 'claude'], deepseek: ['deepseek'], opencode: ['opencode'], hermes: ['hermes'], gemini: ['gemini', 'agy'], 'grok build': ['grok', 'grokbuild'], pi: ['pi']};
// 图标统一来自 service-icons.js：统计页、账号页、供应商页共用一份，
// 这里不再各写一套，避免同一个 harness 在三个地方长得不一样。
const SECTION_MAP = [
  [/^Codex 额度$|^额度操作$|^混合供应商$|^Codex/, 'codex'],
  [/^Claude 服务配置$/, 'claude'],
  [/^Claude Desktop$/, 'claude-desktop'],
  [/^DeepSeek Harness$/, 'deepseek'],
  [/^OpenCode 配置$|^OpenCode$/, 'opencode'],
  [/^Hermes$/, 'hermes'],
  [/^Gemini CLI$/, 'gemini'],
  [/^Grok Build$/, 'grok build'],
  [/^Pi$/, 'pi'],
];

let harnesses = null;
let accounts = null;
let rail = null;
let select = null;
let loading = true;

function findAccount(value) {
  if (!accounts) return null;
  for (const key of ACCOUNT_KEY[value] || [value]) {
    const found = accounts.find(row => row.app === key);
    if (found) return found;
  }
  return null;
}

function findHarness(value) {
  const app = harnesses?.apps?.[HARNESS_KEY[value]];
  if (app) return app;
  if (value === 'opencode' && harnesses?.opencode) return {profiles: harnesses.opencode.providers || [], activeId: ''};
  return null;
}

function statusOf(value) {
  const account = findAccount(value);
  const app = findHarness(value);
  if (!account && !app) return loading ? {level: 'loading', text: '检测中…'} : {level: 'unknown', text: '未检测'};
  if (account?.installed === false) return {level: 'muted', text: '未安装'};
  const profiles = app?.profiles || [];
  const active = profiles.find(profile => profile.id === app?.activeId);
  let text = account?.model || active?.name || '';
  if (!text && profiles.length) text = profiles.length + ' 个配置';
  if (!text && account?.status && account.configured !== false) text = account.status;
  if (!text) return {level: 'warn', text: '未配置'};
  const ok = Boolean(account?.model || active || profiles.length) || account?.configured === true;
  return {level: ok ? 'ok' : 'warn', text};
}

function sectionHarness(node) {
  const title = node.querySelector('h3, h2')?.textContent?.trim() || '';
  for (const [pattern, value] of SECTION_MAP) if (pattern.test(title)) return value;
  return null;
}

function orderPanes() {
  const content = document.querySelector('.harness-workspace-content');
  if (!content) return;
  for (const section of content.querySelectorAll('.harness-codex-providers')) {
    const pane = section.closest('.harness-workspace-pane');
    if (pane && pane.parentElement === content && pane !== content.lastElementChild) content.append(pane);
  }
}

function applyFilter() {
  orderPanes();
  const active = select?.value;
  for (const pane of document.querySelectorAll('.harness-workspace-pane')) {
    const panels = [...pane.querySelectorAll('.panel')];
    const paneOwner = pane.dataset.harnessPane;
    if (paneOwner) {
      // 以 pane 自身归属为准，避免 Claude Desktop 内的「混合供应商」「Codex 额度」
      // 因标题正则命中 codex 而被误隐藏或泄漏到 Codex 页签。
      const show = !active || paneOwner === active;
      pane.hidden = !show;
      pane.style.display = show ? '' : 'none';
      for (const panel of panels) {
        panel.hidden = false;
        panel.classList.add('harness-panel');
      }
      continue;
    }
    const owners = new Set(panels.map(sectionHarness).filter(Boolean));
    // 供应商 面板（没有 harness 归属）只在 Codex 下显示
    const show = owners.size ? (!active || owners.has(active)) : active === 'codex';
    pane.hidden = !show;
    pane.style.display = show ? '' : 'none';
    for (const panel of panels) {
      const owner = sectionHarness(panel);
      if (owner) panel.hidden = Boolean(active) && owner !== active;
      panel.classList.add('harness-panel');
    }
  }
}

function paint() {
  if (!rail || !select) return;
  for (const chip of rail.querySelectorAll('.harness-chip')) {
    const active = chip.dataset.harness === select.value;
    chip.classList.toggle('is-active', active);
    chip.setAttribute('aria-selected', String(active));
    chip.tabIndex = active ? 0 : -1;
    const status = statusOf(chip.dataset.harness);
    chip.dataset.level = status.level;
    chip.title = `${LABELS[chip.dataset.harness] || chip.dataset.harness} · ${status.text}`;
  }
  applyFilter();
}

function build(target) {
  const node = document.createElement('div');
  node.className = 'harness-rail';
  node.setAttribute('role', 'tablist');
  node.setAttribute('aria-label', '切换客户端');
  for (const option of [...target.options]) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'harness-chip';
    chip.dataset.harness = option.value;
    chip.setAttribute('role', 'tab');
    chip.innerHTML = `${serviceIcon(LABELS[option.value] || option.value) || serviceIcon(option.value)}<span class="harness-dot"></span>`;
    chip.setAttribute('aria-label', LABELS[option.value] || option.text);
    chip.addEventListener('click', () => {
      if (target.value === option.value) return;
      target.value = option.value;
      target.dispatchEvent(new Event('change', {bubbles: true}));
      paint();

    });
    node.append(chip);
  }
  node.addEventListener('keydown', (event) => {
    const chip = event.target.closest?.('.harness-chip');
    if (!chip) return;
    const chips = [...node.querySelectorAll('.harness-chip')];
    const index = chips.indexOf(chip);
    let next = -1;
    if (event.key === 'ArrowRight') next = (index + 1) % chips.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + chips.length) % chips.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = chips.length - 1;
    else return;
    event.preventDefault();
    const targetChip = chips[next];
    if (targetChip) {
      targetChip.click();
      targetChip.focus();
    }
  });
  return node;
}

async function load() {
  loading = true;
  const tasks = [];
  if (!harnesses) tasks.push(api('harnesses').then(value => { harnesses = value; }).catch(() => {}));
  if (!accounts?.length) tasks.push(api('model-accounts').then(value => { accounts = value?.accounts || []; }).catch(() => {}));
  if (!tasks.length) { loading = false; paint(); return; }
  await Promise.all(tasks);
  loading = false;
  paint();
}

// 只接受真正参与布局的 select：隐藏抽屉里可能残留同名控件。
function visibleSelect() {
  const all = [...document.querySelectorAll('select[data-harness-choice]')];
  const shown = all.filter(node => !node.closest('[hidden],[inert]'));
  return shown.find(node => node.getBoundingClientRect().width > 0) || shown[0] || null;
}

function mount() {
  const target = visibleSelect();
  if (!target) return;
  // 挂到 main 下、标题行之后。曾经挂在 .heading 里，会被
  // `main .heading:has(nav.management-tabs) > div{display:contents}` 拆成 0×0，
  // 子按钮直接变成 heading 的 flex 项，于是 order 失效、切换条跑到标题上方。
  const main = target.closest('main');
  const heading = main?.querySelector(':scope > .heading') || target.closest('.heading');
  if (!main || !heading) return;
  target.closest('label')?.classList.add('harness-select-hidden');
  if (select === target && rail?.isConnected && rail.parentElement === main) { paint(); return; }
  select = target;
  rail?.remove();
  rail = build(target);
  // 清掉所有旧实例，包括上一轮遗留的 0×0 隐藏节点。
  document.querySelectorAll('.harness-rail').forEach(function (n) { if (n !== rail) n.remove(); });
  heading.insertAdjacentElement('afterend', rail);
  if (!target.dataset.harnessRailBound) {
    target.dataset.harnessRailBound = 'true';
    target.addEventListener('change', paint);
  }
  paint();
  if (!harnesses || !accounts?.length) void load();
}

subscribeRouteMount(mount);


// 切换 服务配置 / 模型目录 / 运行状态 时内容高度变化，回到顶部避免“乱跳”。
window.addEventListener('hashchange', () => {
  requestAnimationFrame(() => window.scrollTo({ top: 0, left: 0 }));
});

// 统计页 harness 过滤：用图标+名称标签行替代下拉，并含「全部」
(function () {
  if (window.__cmcStatsHarnessChips) return;
  window.__cmcStatsHarnessChips = true;
  // 品牌标与别名都在 service-icons.js，这里只保留统计页自己的 KEY 归一。
  var KEY = {codex: 'codex', agy: 'antigravity', antigravity: 'antigravity', zcode: 'zcode', claude: 'claude', 'claude-desktop': 'claude-desktop', deepseek: 'deepseek', opencode: 'opencode', hermes: 'hermes', gemini: 'gemini', grok: 'grok', 'grok build': 'grok', grokbuild: 'grok', pi: 'pi', research: 'research'};
  function icon(value) {
    return serviceIcon(KEY[value] || value);
  }
  function sync(sel, row) {
    for (var chip of row.querySelectorAll('.harness-chip')) {
      var on = chip.dataset.tokenHarness === sel.value;
      chip.classList.toggle('is-active', on);
      chip.setAttribute('aria-selected', String(on));
    }
  }
  function build() {
    var sel = document.querySelector('select[data-token-filter="harness"]');
    var head = document.querySelector('main > .heading');
    if (!sel || !head) return;
    var row = document.querySelector('.stats-harness-chips');
    if (!row) {
      row = document.createElement('div');
      row.className = 'stats-harness-chips';
      row.setAttribute('role', 'tablist');
      row.setAttribute('aria-label', 'harness 过滤');
      [].slice.call(sel.options).forEach(function (option) {
        var chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'harness-chip';
        chip.dataset.tokenHarness = option.value;
        // 没有品牌图标时用首字母方块占位。名字本身完整显示，别把整段再拼一遍。
        var name = option.value === 'all' ? '全部' : String(option.textContent || '').trim();
        var mark = option.value === 'all' ? '' : (icon(option.value) || '<span class="chip-letter">' + (name.slice(0, 1) || '?') + '</span>');
        chip.innerHTML = mark + '<span class="harness-name">' + name + '</span>';
        chip.addEventListener('click', function () {
          sel.value = option.value;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          sync(sel, row);
        });
        row.appendChild(chip);
      });
      head.insertAdjacentElement('afterend', row);
      var label = sel.closest('.harness-filter') || sel.closest('label');
      if (label) label.style.display = 'none';
    } else {
      // Once wrapped, the strip's sibling is the arrow nav, not the heading —
      // compare the shell's position instead so build() stays idempotent.
      var host = row.closest('.harness-chips-shell') || row;
      if (host.previousElementSibling !== head) head.insertAdjacentElement('afterend', host);
    }
    sync(sel, row);
    // Windows uses overlay scrollbars: the strip scrolls but shows nothing, so
    // narrow windows gave no hint that more chips sit to the right. Wrap it once
    // in a shell with arrow buttons. The shell is looked up by idempotent query,
    // never re-created — `build()` runs every 500ms.
    var shell = row.closest('.harness-chips-shell');
    if (!shell) {
      shell = document.createElement('div');
      shell.className = 'harness-chips-shell';
      row.parentNode.insertBefore(shell, row);
      shell.appendChild(row);
      var nav = document.createElement('div');
      nav.className = 'harness-chips-nav';
      nav.innerHTML = '<button type="button" data-chip-scroll="-1" aria-label="向左滚动">‹</button><button type="button" data-chip-scroll="1" aria-label="向右滚动">›</button>';
      nav.addEventListener('click', function (event) {
        var dir = event.target.closest('[data-chip-scroll]');
        if (!dir) return;
        row.scrollBy({ left: Number(dir.dataset.chipScroll) * Math.max(200, row.clientWidth * 0.7), behavior: 'smooth' });
      });
      shell.appendChild(nav);
      row.addEventListener('scroll', paintNav);
      new ResizeObserver(paintNav).observe(row);
    }
    paintNav();
    function paintNav() {
      var nav = shell.querySelector('.harness-chips-nav');
      if (!nav) return;
      var max = row.scrollWidth - row.clientWidth;
      shell.classList.toggle('is-scrollable', max > 2);
      nav.querySelector('[data-chip-scroll="-1"]').disabled = row.scrollLeft <= 1;
      nav.querySelector('[data-chip-scroll="1"]').disabled = row.scrollLeft >= max - 1;
    }
  }
  // A previous build could leave stale shells behind when the page re-renders.
  function prune() {
    var shells = [].slice.call(document.querySelectorAll('.harness-chips-shell'));
    var live = null;
    for (var shell of shells) {
      var chips = shell.querySelector('.stats-harness-chips');
      if (chips && chips.querySelector('.harness-chip') && !live) { live = shell; continue; }
      if (shell !== live) shell.remove();
    }
  }
  subscribeRouteMount(function () { build(); prune(); });
})();