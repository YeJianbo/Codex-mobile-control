/* 02-message-actions.js —— 给助手回复加悬停操作条（复制 / 重新发送 / 更多）

   为什么这么做：
   - 现在 #events 里 .message.assistant 的 button 数量是 0，
     复制只能靠右键菜单（"复制 / 选择文本"），且没有重试入口。
   - 而队列里的消息反而有完整菜单（console.js:2021 编辑消息 / 重试发送 / 复制错误详情），
     说明能力都在，只是没给"已完成的回复"。

   设计参照：assistant-ui 的 ActionBarPrimitive.Root
   （artifacts/references/assistant-ui/packages/react/src/primitives/actionBar/ActionBarRoot.tsx）
   - autohide: "always"        → 悬停/聚焦才出现，不干扰阅读
   - autohideFloat: "always"   → 空间不够时浮动到副本位置
   - hideWhenRunning: true     → 任务进行中先不显示，避免误点
   触摸端（pointer: coarse）改为常显。

   注入位置：server/public/console.html 末尾，console.js 之后：
   <script type="module" src="/message-actions.js"></script>
*/
(function () {
  'use strict';

  const HOST = document.querySelector('#events');
  if (!HOST) return;

  const isTouch = window.matchMedia('(pointer: coarse)').matches;

  const ICONS = {
    copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
    retry: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v5h-5"/></svg>',
    more: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/></svg>',
    check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
  };

  function assistantMessages(root) {
    return [...root.querySelectorAll('.message.assistant')].filter(
      (node) => !node.closest('.dsh-process-root')
    );
  }

  function groupArticles(article) {
    const groupId = article.dataset.replyGroup;
    if (!groupId) return [article];
    return assistantMessages(HOST).filter((node) => node.dataset.replyGroup === groupId);
  }

  function textOf(article) {
    return groupArticles(article)
      .map((node) => {
        const md = node.querySelector('.markdown');
        return (md ? md.innerText : node.innerText).trim();
      })
      .filter(Boolean)
      .join('\n\n');
  }

  async function copy(text, button) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.append(ta); ta.select();
      try { document.execCommand('copy'); } finally { ta.remove(); }
    }
    const old = button.innerHTML;
    button.innerHTML = ICONS.check;
    button.setAttribute('aria-label', '已复制');
    setTimeout(() => { button.innerHTML = old; button.setAttribute('aria-label', '复制回复'); }, 1200);
  }

  // 重新发送 = 把上一条用户消息回填到输入框（不擅自触发运行）
  function resend(article) {
    const first = groupArticles(article)[0] || article;
    let node = first.previousElementSibling;
    while (node && !node.classList.contains('message')) node = node.previousElementSibling;
    while (node && !node.classList.contains('user')) node = node.previousElementSibling;
    const text = node ? node.innerText.trim() : '';
    const prompt = document.querySelector('#prompt');
    if (!prompt) return;
    if (text) {
      prompt.value = text;
      prompt.dispatchEvent(new Event('input', { bubbles: true }));
    }
    prompt.focus();
    prompt.setSelectionRange(prompt.value.length, prompt.value.length);
  }

  function build(article) {
    if (article.querySelector(':scope > .msg-actions')) return;
    const bar = document.createElement('div');
    bar.className = 'msg-actions';

    const mk = (icon, label, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'msg-action';
      b.setAttribute('aria-label', label);
      b.title = label;
      b.innerHTML = icon;
      b.addEventListener('click', (e) => { e.stopPropagation(); onClick(b); });
      return b;
    };

    bar.append(mk(ICONS.copy, '复制回复', (b) => copy(textOf(article), b)));
    bar.append(mk(ICONS.retry, '重新编辑并发送', () => resend(article)));
    article.append(bar);
  }

  function decorate(root) {
    const articles = assistantMessages(root);
    const tails = new Set();
    const byGroup = new Map();
    for (const article of articles) {
      const groupId = article.dataset.replyGroup;
      if (!groupId) tails.add(article);
      else byGroup.set(groupId, article);
    }
    for (const article of byGroup.values()) tails.add(article);
    for (const article of articles) {
      if (tails.has(article)) {
        build(article);
      } else {
        article.querySelector(':scope > .msg-actions')?.remove();
      }
    }
  }

  decorate(HOST);
  new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'childList' || m.type === 'attributes') {
        decorate(HOST);
        break;
      }
    }
  }).observe(HOST, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-reply-group', 'data-reply-group-tail'],
  });

  // 触摸端常显；鼠标端靠 CSS :hover / :focus-within
  if (isTouch) document.documentElement.classList.add('msg-actions-always');

  /* 注意：这里不用 pointer-events:none 做隐藏。
     hover 才出现 + pointer-events 切换会形成死锁：
     指针要落在按钮上才触发 :hover，而按钮在未 hover 时不可命中。
     改用 opacity + 可见性过渡，按钮始终可聚焦、可点击。 */
  const css = `
  .message.assistant { position: relative; }
  .msg-actions {
    display: flex; gap: 2px; margin-top: 4px;
    opacity: 0; transform: translateY(-2px);
    transition: opacity 120ms ease, transform 120ms ease;
  }
  .message.assistant:hover > .msg-actions,
  .message.assistant:focus-within > .msg-actions,
  .msg-actions-always .message.assistant > .msg-actions {
    opacity: 1; transform: none;
  }
  /* 键盘用户：按钮获得焦点时整条必须可见 */
  .msg-actions:focus-within { opacity: 1; transform: none; }
  .msg-action {
    display: inline-flex; align-items: center; justify-content: center;
    width: 32px; height: 32px; padding: 0;
    border-radius: 9px; color: var(--muted);
    background: transparent;
  }
  .msg-action:hover { background: var(--accent-soft); color: var(--ink); }
  .msg-action svg { width: 16px; height: 16px; }
  @media (pointer: coarse) {
    .msg-action { width: 44px; height: 44px; }
    .msg-action svg { width: 18px; height: 18px; }
  }
  `;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.append(style);
})();
