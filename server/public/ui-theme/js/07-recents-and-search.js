/* 07-recents-and-search.js —— 最近会话限长 + 搜索框直接露出
   注入：内联进 public/console.js（见 scripts/apply-theme.mjs）

   为什么做：100 条会话平铺是一堵墙；应用自带搜索（#sidebarSearchBox）却默认藏着。

   幂等性同 06：所有写入先判等，避免 MutationObserver 自触发成死循环。
*/
(() => {
  'use strict';
  const scroller = document.querySelector('.sidebar-scroll');
  const list = document.getElementById('threads');
  if (!scroller || !list) return;

  const KEY = 'cmc.recentsExpanded';
  const LIMIT = 12;
  let toggle = null;

  function applyLimit() {
    let expanded = false;
    try { expanded = localStorage.getItem(KEY) === 'true'; } catch {}

    const collapsed = !expanded;
    if (list.classList.contains('recents-collapsed') !== collapsed) {
      list.classList.toggle('recents-collapsed', collapsed);
    }

    const total = list.querySelectorAll('.thread-row').length;
    if (!toggle) {
      toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'recents-toggle';
      toggle.addEventListener('click', () => {
        let next = false;
        try {
          next = localStorage.getItem(KEY) !== 'true';
          localStorage.setItem(KEY, String(next));
        } catch {}
        applyLimit();
      });
      list.after(toggle);
    }
    const hidden = total <= LIMIT;
    if (toggle.hidden !== hidden) toggle.hidden = hidden;
    const label = expanded ? '收起会话列表' : `显示全部 ${total} 条会话`;
    if (toggle.textContent !== label) toggle.textContent = label;
    const aria = String(expanded);
    if (toggle.getAttribute('aria-expanded') !== aria) toggle.setAttribute('aria-expanded', aria);
  }

  function revealSearch() {
    const box = document.getElementById('sidebarSearchBox');
    if (!box || !box.hidden) return;
    box.hidden = false;
    document.getElementById('search')?.blur();
  }

  let busy = false;
  function run() {
    if (busy) return;
    busy = true;
    try { applyLimit(); revealSearch(); } catch {} finally { busy = false; }
  }

  run();
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; run(); });
  }).observe(scroller, { childList: true, subtree: true });
  setTimeout(run, 800);

  const css = document.createElement('style');
  css.textContent = `
    #threads.recents-collapsed .thread-row:nth-child(n + ${LIMIT + 1}) { display: none; }
    .recents-toggle, .projects-toggle {
      display: block; width: 100%; margin: 1px 0 6px;
      padding: 6px 10px; border-radius: 9px;
      color: #5b665f; font: inherit; font-size: 13px;
      text-align: left; background: transparent; border: 0; cursor: pointer;
    }
    .recents-toggle:hover, .projects-toggle:hover {
      background: #eef1ee; color: #2f3a35;
    }
  `;
  document.head.append(css);
})();
