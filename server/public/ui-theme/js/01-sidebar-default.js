/* 01-sidebar-default.js —— 桌面端默认展开侧栏
   注入：内联进 public/console.js（见 scripts/apply-theme.mjs）

   实测到的事实（别再简化掉）：
   1) 应用**自己会在启动后加载会话列表**（约 2.5s 后 #threads 变成 100 行），
      和侧栏是否展开无关；
   2) 如果在列表加载完成前就去点 #openDrawer，列表会一直是 0 行——
      那次点击打断了应用自己的初始化；
   3) 只在 <head> 里预写 localStorage['cmc.sidebarExpanded']='true' 也不行：
      侧栏会"展开但空着"。

   所以：等列表就绪（或有 60 个项目说明数据已到）再展开，最多等 15s。
*/
(() => {
  'use strict';
  const KEY = 'cmc.sidebarExpanded';

  let stored = null;
  try { stored = localStorage.getItem(KEY); } catch {}
  if (stored !== null) return;            // 用户选过展开/收起，尊重
  if (window.innerWidth < 1024) return;   // 移动端不自动展开

  let tries = 0;
  const rows = () => document.querySelectorAll('#threads .thread-row').length;
  const projects = () => document.querySelectorAll('#projects .project-row').length;

  function expand() {
    const btn = document.getElementById('openDrawer');
    if (!btn) return;
    if (btn.getAttribute('aria-expanded') === 'true') return;
    btn.click();
  }

  function tick() {
    const btn = document.getElementById('openDrawer');
    if (!btn) return schedule();
    if (btn.getAttribute('aria-expanded') === 'true') return;   // 已经开着

    // 就绪信号必须是"会话行已出现"。
    // 项目行比会话行早加载得多，用项目当就绪会展开过早，反而把会话列表顶成空。
    const dataReady = rows() > 0;
    if (dataReady) return expand();
    if (tries > 24) return expand();        // 兜底：6s 还没数据也展开
    schedule();
  }

  function schedule() {
    tries += 1;
    if (tries < 60) setTimeout(tick, 250);
  }

  tick();
})();
