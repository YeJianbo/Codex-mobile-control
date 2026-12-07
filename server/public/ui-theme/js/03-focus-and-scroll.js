/* 03-focus-and-scroll.js —— 三件事：切换后焦点归位、对话框焦点陷阱、粘底滚动

   1) 焦点归位
      实测：点击侧栏会话后，如果侧栏列表被重建，document.activeElement 会变成 <body>。
      结果：键盘用户下一次按键落空；想直接打字还得再点输入框。

   2) 对话框焦点陷阱
      实测：连接设置弹窗内 Tab 24 次，有 4 次逃逸到页面背景（BODY / 侧栏按钮）。
      WCAG 2.4.3 失败。这里用最稳的原生组合：inert 背景 + Tab 首尾包裹。

   3) 粘底滚动
      参照 stackblitz-labs/use-stick-to-bottom 的三条关键设计：
      - 用 ResizeObserver 感知内容变高（流式内容长度不可预测），而不是监听 scroll；
      - 用户上滑立即取消"粘底"，并把 isAtBottom 暴露给"回到最新"按钮；
      - 恢复时用速度弹簧/平滑滚动，而不是固定时长缓动。
      注意：本文件只接管"是否跟随"，不删除现有 renderConversation(followLatest) 逻辑；
      若两者冲突，优先保留本文件的判定，把旧的 followLatest 改为调用 stick.pin()。

   注入位置：server/public/console.html 末尾（console.js 之后）
*/
(function () {
  'use strict';

  /* ---------- 1) 切换会话后，焦点不要掉到 body ---------- */
  document.addEventListener('click', (e) => {
    const row = e.target.closest?.('.thread-row, .project-row');
    if (!row) return;
    setTimeout(() => {
      if (document.activeElement !== document.body) return;
      const prompt = document.querySelector('#prompt');
      if (prompt && !prompt.closest('[hidden]')) prompt.focus({ preventScroll: true });
    }, 260);
  }, true);

  /* ---------- 2) 对话框焦点陷阱 ---------- */
  const FOCUSABLE = [
    'a[href]', 'button:not([disabled])', 'input:not([disabled])',
    'select:not([disabled])', 'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  function trap(dialog) {
    if (dialog.dataset.trapBound) return;
    dialog.dataset.trapBound = '1';
    dialog.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const items = [...dialog.querySelectorAll(FOCUSABLE)]
        .filter((el) => el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden');
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
  }

  // 背景 inert：弹窗打开时把主区与侧栏摘出焦点树
  function syncInert() {
    const open = [...document.querySelectorAll('dialog[open]')];
    const bg = [document.querySelector('#main'), document.querySelector('#sidebar'), document.querySelector('.nav-rail')].filter(Boolean);
    for (const el of bg) el.inert = open.length > 0;
    for (const d of open) trap(d);
  }

  new MutationObserver(syncInert).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'] });
  document.addEventListener('toggle', syncInert, true);

  /* ---------- 3) 粘底滚动 ---------- */
  const scroller = document.querySelector('#conversationScroll');
  const content = document.querySelector('#events');
  if (scroller && content) {
    const NEAR = 48;            // 距底 48px 内视为"在底部"
    let pinned = true;
    let userScrolling = false;

    const atBottom = () => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < NEAR;
    const jumpBtn = document.querySelector('#jumpLatest');

    const syncButton = () => {
      if (!jumpBtn) return;
      const show = !pinned && scroller.scrollHeight > scroller.clientHeight + 8;
      jumpBtn.hidden = !show;
    };

    // 用户上滑 → 立刻脱离跟随（这是"边生成边读"的关键）
    scroller.addEventListener('wheel', (e) => {
      if (e.deltaY < 0) { pinned = false; syncButton(); }
    }, { passive: true });

    scroller.addEventListener('touchstart', () => { userScrolling = true; }, { passive: true });
    scroller.addEventListener('touchend', () => { userScrolling = false; }, { passive: true });

    scroller.addEventListener('scroll', () => {
      if (userScrolling) return;
      const nowAtBottom = atBottom();
      // 只有"真的滚到底"才重新粘住，避免程序滚动把自己锁死
      if (nowAtBottom) pinned = true;
      else if (scroller.scrollTop < scroller.scrollHeight - scroller.clientHeight - NEAR * 2) pinned = false;
      syncButton();
    }, { passive: true });

    // 内容变高（流式输出）→ 若仍粘底则跟随
    const ro = new ResizeObserver(() => {
      if (!pinned) return;
      scroller.scrollTop = scroller.scrollHeight;
    });
    ro.observe(content);

    jumpBtn?.addEventListener('click', () => {
      pinned = true;
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
      syncButton();
    });

    window.__stick = {
      pin() { pinned = true; scroller.scrollTop = scroller.scrollHeight; syncButton(); },
      unpin() { pinned = false; syncButton(); },
      get pinned() { return pinned; },
      get atBottom() { return atBottom(); },
    };
  }
})();
