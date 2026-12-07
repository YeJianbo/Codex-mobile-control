/* 06-recent-first.js —— 侧栏重排：最近会话优先，项目折叠
   注入：内联进 public/console.js（见 scripts/apply-theme.mjs）

   为什么做：侧栏展开后第一眼是 60 个项目（约 2040px），而"最近会话"在 2633px 之下。

   幂等性（踩过的坑）：
     用 MutationObserver 监听 subtree 后，任何一次 DOM 写入都会再次触发回调。
     所以 **所有写入都必须先判断"值是否已经正确"**，否则就是无限循环，
     会把 DOMContentLoaded 卡死——整页打不开。
*/
(() => {
  'use strict';
  const scroller = document.querySelector('.sidebar-scroll');
  if (!scroller) return;

  const ROWS = 6;
  const KEY = 'cmc.projectsExpanded';

  function pair(listId) {
    const list = document.getElementById(listId);
    if (!list) return null;
    let heading = list.previousElementSibling;
    while (heading && !heading.classList.contains('list-heading')) heading = heading.previousElementSibling;
    return { list, heading };
  }

  /* 把 (标题, 列表) 作为一对搬到最前；已就位则一个字节都不写 */
  function movePairToTop({ heading, list }) {
    if (!heading) return;
    if (scroller.firstElementChild !== heading) scroller.insertBefore(heading, scroller.firstElementChild);
    if (heading.nextElementSibling !== list) heading.after(list);
  }

  function isBefore(node, other) {
    if (!node || !other) return false;
    return Boolean(node.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING);
  }

  let toggle = null;

  function applyCollapse() {
    const projects = document.getElementById('projects');
    if (!projects) return;
    let expanded = false;
    try { expanded = localStorage.getItem(KEY) === 'true'; } catch {}

    const rowH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--thread-row-h')) || 34;
    const maxHeight = expanded ? '' : `${rowH * ROWS}px`;
    if (projects.style.maxHeight !== maxHeight) projects.style.maxHeight = maxHeight;
    const overflow = expanded ? '' : 'hidden';
    if (projects.style.overflow !== overflow) projects.style.overflow = overflow;

    const count = projects.querySelectorAll('.project-row').length;
    if (!toggle) {
      toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'projects-toggle';
      toggle.addEventListener('click', () => {
        let next = false;
        try {
          next = localStorage.getItem(KEY) !== 'true';
          localStorage.setItem(KEY, String(next));
        } catch {}
        applyCollapse();
      });
      projects.after(toggle);
    }
    const hidden = count <= ROWS;
    if (toggle.hidden !== hidden) toggle.hidden = hidden;
    const label = expanded ? '收起项目' : `展开全部 ${count} 个项目`;
    if (toggle.textContent !== label) toggle.textContent = label;
    const aria = String(expanded);
    if (toggle.getAttribute('aria-expanded') !== aria) toggle.setAttribute('aria-expanded', aria);
  }

  let busy = false;
  function run() {
    if (busy) return;
    busy = true;
    try {
      const recent = pair('threads');
      const projects = pair('projects');
      if (!recent || !projects) return;

      movePairToTop(recent);

      // 置顶 / 进行中 / 子代理：搬到项目之前（本来就靠前就跳过）
      for (const id of ['activeGoals', 'pinnedThreads', 'inactiveAgents']) {
        const p = pair(id);
        if (!p || !p.heading) continue;
        const anchor = projects.heading || projects.list;
        if (isBefore(p.heading, anchor) && !isBefore(anchor, p.heading)) continue;
        if (isBefore(p.heading, anchor)) continue;
        scroller.insertBefore(p.heading, anchor);
        p.heading.after(p.list);
      }

      applyCollapse();
    } catch {
      /* 侧栏结构变化时静默跳过，不影响主流程 */
    } finally {
      busy = false;
    }
  }

  run();
  // rAF 合并，避免一次渲染触发多次重排
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; run(); });
  }).observe(scroller, { childList: true, subtree: true });

  const css = document.createElement('style');
  css.textContent = `
    .projects-toggle {
      display: block; width: 100%; margin: 2px 0 6px;
      padding: 6px 10px; border-radius: 9px;
      color: #5b665f; font: inherit; font-size: 13px;
      text-align: left; background: transparent; border: 0; cursor: pointer;
    }
    .projects-toggle:hover { background: #eef1ee; color: #2f3a35; }
  `;
  document.head.append(css);
})();
