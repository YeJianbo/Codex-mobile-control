import { currentHashParts, subscribeRouteMount } from './console-management-client.js';

// 统一各 harness 配置卡片的结构：标题 + 徽标 + 右侧主操作，下面统一的行列表。
function orderOverview() {
  const main = document.querySelector('main');
  if (!main) return;
  const overview = main.querySelector('.management-overview-page');
  const heading = main.querySelector('.heading');
  if (!overview || !heading) return;
  // 概览被插到标题前面时，标题和 tab 会跑到页面中间，这里挪回标题下方。
  if (overview.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING) heading.after(overview);
}

function normalize() {
  const { route } = currentHashParts();
  if (!['overview', 'harnesses', 'modelAccounts', 'providers'].includes(route)) return;
  orderOverview();
  for (const panel of document.querySelectorAll('main .panel')) {
    const head = panel.querySelector('.panel-head');
    if (!head) continue;
    head.classList.add('hcard-head');
    const foot = panel.querySelector('.panel-foot');
    const action = foot?.querySelector('button');
    // 把「编辑配置」这类主操作从页脚挪到标题行右侧，和 Claude / OpenCode 保持一致。
    if (action && !head.querySelector('button') && !action.closest('form')) {
      action.classList.add('hcard-primary');
      head.append(action);
    }
    // OpenCode：把常驻的「默认模型」表单收进标题栏按钮，和别的卡保持一致。
    const title = head.querySelector('h3')?.textContent?.trim() || '';
    const form = panel.querySelector('form.claude-profile-form, form');
    if (title === 'OpenCode 配置' && form && !form.dataset.hcardBound && form.querySelector('.claude-profile-fields')) {
      form.dataset.hcardBound = 'true';
      form.hidden = true;
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'hcard-toggle';
      toggle.textContent = '默认模型';
      toggle.setAttribute('aria-expanded', 'false');
      toggle.addEventListener('click', () => {
        form.hidden = !form.hidden;
        toggle.classList.toggle('is-on', !form.hidden);
        toggle.setAttribute('aria-expanded', String(!form.hidden));
      });
      head.append(toggle);
    }
    for (const row of panel.querySelectorAll('.harness-profile,.claude-profile-row')) row.classList.add('hrow');
    for (const list of panel.querySelectorAll('.harness-profiles,.claude-profile-list')) list.classList.add('hlist');
  }
}

subscribeRouteMount(normalize);
