/* admin-theme.js —— 后台外观切换
   注入：内联进 dist/relay-management.js（见 scripts/apply-theme.mjs）

   与聊天端共用同一个键 localStorage['cmc.theme']（system / light / dark），
   所以两边选一次就一致；没设过时跟随系统。

   幂等性：按钮只建一次，文案只在状态变化时写（避免 MutationObserver 自触发）。
*/
(() => {
  'use strict';
  const KEY = 'cmc.theme';
  const root = document.documentElement;
  const mq = window.matchMedia('(prefers-color-scheme: dark)');

  function choice() {
    try { return localStorage.getItem(KEY) || 'system'; } catch { return 'system'; }
  }

  function effective() {
    const c = choice();
    if (c === 'system') return mq.matches ? 'dark' : 'light';
    return c;
  }

  function apply() {
    const c = choice();
    if (c === 'system') root.removeAttribute('data-theme');
    else root.dataset.theme = c;
    syncButton();
  }

  function syncButton() {
    const btn = document.getElementById('rd-theme-toggle');
    if (!btn) return;
    const c = choice();
    const now = effective();
    const label = c === 'system' ? `跟随系统 · ${now === 'dark' ? '深色' : '浅色'}`
      : c === 'dark' ? '深色' : '浅色';
    if (btn.dataset.state !== c + now) {
      btn.dataset.state = c + now;
      btn.textContent = label;
      btn.setAttribute('aria-label', `外观：${label}，点击切换`);
      btn.title = '切换外观：跟随系统 / 浅色 / 深色';
    }
  }

  function cycle() {
    const c = choice();
    const next = c === 'system' ? 'light' : c === 'light' ? 'dark' : 'system';
    try { localStorage.setItem(KEY, next); } catch {}
    apply();
  }

  function ensureButton() {
    if (document.getElementById('rd-theme-toggle')) return syncButton();
    const host = document.querySelector('.workspace header') || document.querySelector('header');
    if (!host) return;
    const btn = document.createElement('button');
    btn.id = 'rd-theme-toggle';
    btn.type = 'button';
    btn.className = 'rd-theme-toggle';
    btn.addEventListener('click', cycle);
    host.append(btn);
    syncButton();
  }

  function start() {
    try { apply(); ensureButton(); } catch {}
  }

  start();
  // 顶栏可能重绘：只在缺少按钮时补，写操作本身幂等
  try {
    new MutationObserver(() => { ensureButton(); }).observe(document.body, { childList: true, subtree: true });
  } catch {}
  mq.addEventListener?.('change', apply);
  setTimeout(start, 600);
})();
