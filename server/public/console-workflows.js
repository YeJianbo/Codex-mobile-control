// Thread workflows in the original chat page.
//
// A conversation that owns workflows gets one quiet dock above the composer
// while a run is active, and one entry in the chat header that stays available
// afterwards. Dismissing the dock only hides that run's banner: it never stops
// the run, and the entry plus history remain. Once the run is no longer active
// the dock disappears on its own; nothing here keeps a finished run in the
// message flow.
//
// The panel reads the console's existing projection:
//   GET workflow-studio/thread-activity?threadId=…
//   GET workflow-studio/view?workflowId=…&runId=…
//   GET workflow-studio/actor-session?workflowId=…&runId=…&nodeId=… (参与者会话)
// Messages go through the chat's own markdownNode (marked + DOMPurify), so a
// workflow message renders exactly like a chat message.
const ACTIVE = new Set(['running', 'waiting_approval', 'uncertain']);
const STATUS = {
  ready: '就绪', running: '运行中', waiting_approval: '等待审批', completed: '已完成',
  failed: '失败', stopped: '已停止', uncertain: '状态待确认', pending: '待执行', skipped: '未执行',
};
const NODE_STATUS = {
  running: '执行中', waiting_approval: '等待审批', completed: '已完成', failed: '失败',
  stopped: '已停止', pending: '待执行', skipped: '未执行', uncertain: '状态待确认',
};

export function createThreadWorkflows({
  api, run, el, button, toast, errorMessage, getState, markdownNode,
}) {
  let dock = null;
  let entry = null;
  let dialog = null;
  let dialogBody = null;
  let dialogTitle = null;
  let dialogStatus = null;
  let workflows = [];
  let threadId = '';
  let request = 0;
  let reading = false;
  let queued = false;
  let unchanged = 0;
  let timer = null;
  let signature = '';
  const dismissed = new Set();
  let open = null; // {workflowId, runId, view, selected, request, timer}
  let panelRequest = 0;

  const connected = () => {
    const state = getState();
    return Boolean(state.connected && state.capabilities?.includes('workflow-thread-activity'));
  };
  const activeWorkflows = () => workflows.filter((workflow) => ACTIVE.has(workflow.status));
  const workflowKey = (workflow) => workflow.id + '|' + (workflow.runId || '');

  function ensureShell() {
    const header = document.querySelector('.chat-header-actions');
    if (header && !entry) {
      entry = el('button', 'cwf-entry');
      entry.type = 'button';
      entry.hidden = true;
      entry.setAttribute('aria-haspopup', 'dialog');
      entry.setAttribute('aria-label', '本会话工作流');
      entry.onclick = () => showList();
      header.prepend(entry);
    }
    const anchor = document.querySelector('#goalDock') || document.querySelector('.composer-wrap .composer')?.parentElement;
    if (anchor && !dock) {
      dock = el('div', 'cwf-dock');
      dock.hidden = true;
      dock.setAttribute('aria-label', '运行中的工作流');
      anchor.before(dock);
    }
  }

  function ensureDialog() {
    if (dialog) return;
    dialog = el('dialog', 'cwf-dialog');
    dialog.setAttribute('aria-label', '工作流');
    const sheet = el('div', 'cwf-sheet');
    const head = el('header', 'cwf-head');
    const text = el('div', 'cwf-head-text');
    dialogTitle = el('h2');
    dialogStatus = el('p', 'cwf-head-status');
    text.append(dialogTitle, dialogStatus);
    const close = button('关闭', () => dialog.close(), 'cwf-close');
    close.setAttribute('aria-label', '关闭工作流详情');
    close.innerHTML = closeIcon();
    head.append(text, close);
    dialogBody = el('div', 'cwf-body');
    sheet.append(head, dialogBody);
    dialog.append(sheet);
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
    dialog.addEventListener('close', () => stopPanel());
    document.body.append(dialog);
  }

  function closeIcon() {
    return '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
  }

  function label(value) {
    return STATUS[value] || value || '工作流';
  }

  function progressText(workflow) {
    const nodes = Array.isArray(workflow.nodes) ? workflow.nodes : [];
    if (!nodes.length) return '';
    const live = nodes.filter((node) => ACTIVE.has(node.status));
    if (live.length > 1) return `${live.length} 步并行执行`;
    if (live.length === 1) {
      const ordinal = nodes.indexOf(live[0]) + 1;
      return `${ordinal}/${nodes.length} · ${live[0].title || '步骤'}`;
    }
    return `${nodes.filter((node) => node.status === 'completed').length}/${nodes.length} 步`;
  }

  function paintEntry() {
    ensureShell();
    if (!entry) return;
    entry.hidden = !workflows.length;
    const active = activeWorkflows().length;
    entry.innerHTML =
      '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M8 2.5 13 5.5 8 8.5 3 5.5z M3 8.5 8 11.5 13 8.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      + '<span>工作流</span>'
      + (active ? '<b>' + active + '</b>' : '');
    entry.setAttribute('aria-label', active ? `本会话工作流，${active} 个在运行` : '本会话工作流');
  }

  function paintDock() {
    ensureShell();
    if (!dock) return;
    const visible = activeWorkflows().filter((workflow) => !dismissed.has(workflowKey(workflow)));
    dock.hidden = !visible.length;
    if (!visible.length) {
      dock.replaceChildren();
      return;
    }
    dock.replaceChildren(...visible.map((workflow) => {
      const row = el('div', 'cwf-row');
      const main = el('button', 'cwf-row-main');
      main.type = 'button';
      main.onclick = () => openWorkflow(workflow);
      const dot = el('span', 'cwf-dot');
      dot.dataset.state = workflow.status;
      const body = el('span', 'cwf-row-text');
      body.append(el('strong', null, workflow.title || '工作流'), el('small', null, progressText(workflow)));
      main.append(dot, body, el('span', 'cwf-row-state', label(workflow.status)));
      const dismiss = button('', () => {
        dismissed.add(workflowKey(workflow));
        paintDock();
      }, 'cwf-dismiss');
      dismiss.setAttribute('aria-label', '收起工作流提示，不停止任务');
      dismiss.title = '收起提示（不会停止任务）';
      dismiss.innerHTML = closeIcon();
      row.append(main, dismiss);
      return row;
    }));
  }

  function render() {
    const state = getState();
    const id = state?.page === 'chat' ? String(state.threadId || '') : '';
    ensureShell();
    if (id !== threadId) {
      stopPanel();
      if (dialog?.open) dialog.close();
      request++;
      unchanged = 0;
      threadId = id;
      workflows = [];
      signature = '';
      stopPoll();
      paintEntry();
      paintDock();
    }
    if (!id || !connected()) {
      stopPoll();
      stopPanelTimer();
      request++;
      workflows = [];
      paintEntry();
      paintDock();
      return;
    }
    paintEntry();
    paintDock();
    ensurePoll();
  }

  function ensurePoll() {
    if (timer || document.hidden) return;
    if (reading) return;
    void read();
    if (open) void loadPanel();
  }

  function stopPoll() {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  async function read() {
    if (reading) { queued = true; return; }
    const state = getState();
    const id = threadId;
    if (document.hidden || !id || state?.page !== 'chat' || !connected()) return;
    stopPoll();
    reading = true;
    const ticket = ++request;
    try {
      const data = await api('/api/console-management/workflow-studio/thread-activity?threadId=' + encodeURIComponent(id));
      if (ticket !== request || id !== threadId || state !== getState()) return;
      workflows = (Array.isArray(data?.workflows) ? data.workflows : []).filter((workflow) => workflow && workflow.id);
      const next = JSON.stringify(workflows.map((workflow) => [workflow.id, workflow.runId, workflow.status,
        (workflow.nodes || []).map((node) => [node.nodeId, node.status, node.activity])]));
      if (next !== signature) {
        unchanged = 0;
        signature = next;
        paintEntry();
        paintDock();
      } else unchanged = Math.min(3, unchanged + 1);
      if (open) syncPanel();
    } catch {
      // A failed badge read is not evidence that the run finished. Keep the
      // last rows and let the next poll or a thread change retry.
    } finally {
      reading = false;
      const again = queued || ticket !== request;
      queued = false;
      if (again) void read();
      else if (!document.hidden && connected() && threadId) {
        const delay = activeWorkflows().length ? Math.min(60000, 12000 * 2 ** unchanged) : Math.min(180000, 45000 * 2 ** unchanged);
        timer = setTimeout(() => { timer = null; void read(); }, delay);
      }
    }
  }

  function changed(event) {
    if (!event || event.threadId !== threadId) return;
    void read();
    if (open) void loadPanel();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { stopPoll(); stopPanelTimer(); return; }
    if (threadId && connected()) changed({threadId});
  });

  function showList() {
    ensureDialog();
    stopPanel();
    dialogTitle.textContent = '本会话工作流';
    dialogStatus.textContent = workflows.length ? workflows.length + ' 个' : '暂无工作流';
    dialogBody.replaceChildren();
    if (!workflows.length) {
      dialogBody.append(el('p', 'cwf-empty', '从工作流页生成或关联后会出现在这里。'));
    } else {
      const list = el('div', 'cwf-list');
      list.append(...workflows.map((workflow) => {
        const item = el('button', 'cwf-list-row');
        item.type = 'button';
        item.onclick = () => openWorkflow(workflow);
        const body = el('span', 'cwf-row-text');
        body.append(el('strong', null, workflow.title || '工作流'), el('small', null, progressText(workflow)));
        const state = el('span', 'cwf-row-state', label(workflow.status));
        state.dataset.state = workflow.status;
        item.append(body, state);
        return item;
      }));
      dialogBody.append(list);
    }
    if (!dialog.open) dialog.showModal();
  }

  async function openWorkflow(workflow) {
    ensureDialog();
    stopPanel();
    open = {workflowId: workflow.id, runId: workflow.runId || '', selected: '', view: null, request: 0, session: null, sessionRequest: 0};
    dialogTitle.textContent = workflow.title || '工作流';
    dialogStatus.textContent = label(workflow.status);
    dialogBody.replaceChildren(el('p', 'cwf-empty', '正在读取工作流…'));
    if (!dialog.open) dialog.showModal();
    await loadPanel();
  }

  function stopPanelTimer() {
    if (open?.timer) clearTimeout(open.timer);
    if (open) open.timer = null;
  }

  function stopPanel() {
    stopPanelTimer();
    dialog?.classList.remove('cwf-session-mode');
    if (open) open.request++;
    open = null;
  }

  async function loadPanel() {
    if (!open || document.hidden || !dialog.open || !connected()) return;
    const owner = open;
    if (owner.loading) { owner.queued = true; return; }
    stopPanelTimer();
    owner.loading = true;
    const ticket = ++owner.request;
    try {
      const query = new URLSearchParams({workflowId: owner.workflowId});
      if (owner.runId) query.set('runId', owner.runId);
      const view = await api('/api/console-management/workflow-studio/view?' + query.toString());
      if (open !== owner || ticket !== owner.request) return;
      const next = JSON.stringify([view.status, view.nodes, view.messages]);
      owner.delay = owner.signature === next ? Math.min(30000, owner.delay * 2) : 4000;
      owner.signature = next;
      owner.view = view;
      if (!owner.selected || !(view.nodes || []).some((node) => node.nodeId === owner.selected)) {
        owner.selected = pickNode(view);
      }
      paintPanel();
      if (owner.session) await refreshSession();
    } catch (failure) {
      if (open !== owner || ticket !== owner.request) return;
      dialogBody.replaceChildren(el('p', 'cwf-empty cwf-error', errorMessage(failure) || '读取工作流失败'));
      owner.delay = 4000;
    } finally {
      owner.loading = false;
      if (open === owner && dialog.open && !document.hidden && connected()) {
        if (owner.queued) { owner.queued = false; void loadPanel(); }
        else if (!owner.view || ACTIVE.has(owner.view.status)) owner.timer = setTimeout(loadPanel, owner.delay);
      }
    }
  }

  function pickNode(view) {
    const nodes = visibleNodes(view?.nodes || []);
    const live = nodes.find((node) => ACTIVE.has(node.status));
    return (live || nodes.find((node) => node.status === 'failed') || nodes[0])?.nodeId || '';
  }

  function visibleNodes(nodes) {
    // 隐藏节点保留：hidden 或 visible=false 的不进列表、不进会话。
    return (Array.isArray(nodes) ? nodes : []).filter((node) => node && node.nodeId && node.hidden !== true && node.visible !== false);
  }

  function nodeWaves(nodes) {
    // 与后端 runBatches 同一条规则：相邻同 parallelGroup 为一批。
    const out = [];
    for (const node of nodes) {
      const group = node.parallelGroup || '';
      const prev = out[out.length - 1];
      if (group && prev && (prev[0].parallelGroup || '') === group) prev.push(node);
      else out.push([node]);
    }
    return out;
  }

  async function openSession(nodeId) {
    if (!open || !nodeId) return;
    const node = (open.view?.nodes || []).find((n) => n.nodeId === nodeId);
    const threadId = node?.threadId || '';
    if (!threadId) {
      toast('该步骤还没有会话记录');
      return;
    }
    const ticket = ++open.sessionRequest;
    open.session = {nodeId, loading: true, threadId};
    paintPanel();
    try {
      // 真实会话只认运行三元组（workflowId/runId/nodeId）：服务端核对节点归属
      // 后才返回其 thread 事件。隐藏步骤会话在普通列表不可见，不能拿 threadId
      // 直接查会话绕开这层核对（与 Android Viewer 同一规则）。
      const query = new URLSearchParams({workflowId: open.workflowId, nodeId});
      if (open.runId) query.set('runId', open.runId);
      const data = await api('/api/console-management/workflow-studio/actor-session?' + query.toString());
      if (!open || ticket !== open.sessionRequest || open.session?.nodeId !== nodeId) return;
      open.session = {nodeId, loading: false, threadId: data.threadId || threadId, status: data.status || node.status || '', events: data.events || [], hasMore: Boolean(data.hasMore)};
    } catch (failure) {
      if (!open || ticket !== open.sessionRequest || open.session?.nodeId !== nodeId) return;
      open.session = {nodeId, loading: false, threadId, error: errorMessage(failure) || '读取会话失败'};
    }
    paintPanel();
  }

  // 面板轮询时静默刷新已打开的参与者会话：不闪 loading、不关面板，失败保留已读内容。
  async function refreshSession() {
    if (!open?.session || open.session.loading) return;
    const owner = open;
    const nodeId = owner.session.nodeId;
    const node = (owner.view?.nodes || []).find((n) => n.nodeId === nodeId);
    if (!node?.threadId) return;
    const ticket = owner.sessionRequest;
    try {
      const query = new URLSearchParams({workflowId: owner.workflowId, nodeId});
      if (owner.runId) query.set('runId', owner.runId);
      const data = await api('/api/console-management/workflow-studio/actor-session?' + query.toString());
      if (!open || open !== owner || ticket !== owner.sessionRequest || owner.session?.nodeId !== nodeId) return;
      owner.session = {nodeId, loading: false, threadId: data.threadId || node.threadId, status: data.status || node.status || '', events: data.events || [], hasMore: Boolean(data.hasMore)};
    } catch {
      return;
    }
    paintPanel();
  }

  function closeSession() {
    if (!open) return;
    open.sessionRequest++;
    open.session = null;
    paintPanel();
  }

  function sessionView(session, node) {
    const card = el('section', 'cwf-card cwf-session');
    const head = el('div', 'cwf-card-head');
    const back = button('返回', () => closeSession(), 'text-button cwf-back');
    back.setAttribute('aria-label', '返回步骤详情');
    head.append(back, el('strong', null, node?.title || '会话'), el('span', 'cwf-node-status', NODE_STATUS[session.status] || session.status || ''));
    if (session.threadId) head.append(el('span', 'cwf-meta', '会话 ' + session.threadId.slice(0, 12)));
    if (session.hasMore) head.append(el('span', 'cwf-meta', '仅最近 20 轮'));
    card.append(head);
    if (session.loading) {
      card.append(el('p', 'cwf-empty', '正在读取会话…'));
      return card;
    }
    if (session.error) {
      const error = el('p', 'cwf-empty cwf-error', session.error);
      card.append(error);
      card.append(button('重试', () => openSession(session.nodeId), 'text-button'));
      return card;
    }
    const events = Array.isArray(session.events) ? session.events : [];
    const list = el('div', 'cwf-session-list');
    let shown = 0;
    for (const event of events) {
      if (!event || typeof event !== 'object') continue;
      if (event.type === 'user.message' && event.text) {
        const bubble = el('div', 'cwf-md');
        bubble.append(markdownNode(event.text));
        const wrap = el('div', 'cwf-message');
        wrap.append(el('div', 'cwf-route', '你'), bubble);
        list.append(wrap);
        shown++;
      } else if (event.type === 'message.delta' && event.text && (event.textComplete || event.textSnapshot || !event.itemId)) {
        const bubble = el('div', 'cwf-md');
        bubble.append(markdownNode(event.text));
        const wrap = el('div', 'cwf-message');
        wrap.append(el('div', 'cwf-route', '子代理'), bubble);
        list.append(wrap);
        shown++;
      }
    }
    if (!shown) list.append(el('p', 'cwf-empty', '暂无会话内容。'));
    card.append(list);
    return card;
  }

  function syncPanel() {
    if (!open) return;
    const current = workflows.find((workflow) => workflow.id === open.workflowId);
    if (current) {
      if (open.view && ACTIVE.has(open.view.status) && !ACTIVE.has(current.status) && (!open.runId || current.runId === open.runId)) void loadPanel();
      dialogTitle.textContent = current.title || dialogTitle.textContent;
      dialogStatus.textContent = label(current.status);
    }
  }

  function paintPanel() {
    const view = open?.view;
    // 会话打开时是独立视图：隐藏节点条与协作消息，只剩会话卡；返回后原图与
    // 同一节点选择都在原位（open.selected 不随会话开关变化）。
    dialog?.classList.toggle('cwf-session-mode', Boolean(open?.session));
    if (!view) return;
    const nodes = visibleNodes(view.nodes);
    const selected = nodes.find((node) => node.nodeId === open.selected) || nodes[0];
    dialogTitle.textContent = view.title || dialogTitle.textContent;
    const done = nodes.filter((node) => node.status === 'completed').length;
    dialogStatus.textContent = label(view.status) + (nodes.length ? ` · ${done}/${nodes.length} 步` : '');
    const body = document.createDocumentFragment();
    if (view.error) {
      const error = el('div', 'cwf-error');
      error.append(markdownNode(view.error));
      body.append(error);
    }
    if (!nodes.length) {
      body.append(el('p', 'cwf-empty', '这份工作流还没有步骤。'));
    } else {
      const strip = el('div', 'cwf-nodes');
      strip.setAttribute('role', 'list');
      // 真实并行连线：相邻同组为一批，多步一批标“同时执行 N 步”，单步与原来一致。
      const indexOf = new Map(nodes.map((node, index) => [node.nodeId, index]));
      const makeItem = (node) => {
        const item = el('button', 'cwf-node');
        item.type = 'button';
        item.setAttribute('role', 'listitem');
        item.setAttribute('aria-pressed', String(node.nodeId === selected?.nodeId));
        item.dataset.state = node.status;
        const title = el('span', 'cwf-node-title', `${(indexOf.get(node.nodeId) || 0) + 1}. ${node.title || '步骤'}`);
        const meta = el('span', 'cwf-node-status', NODE_STATUS[node.status] || node.status || '');
        item.append(title, meta);
        // 模型分工直接写在节点条上：不用点开就知道谁在跑这一步。
        if (node.model) item.append(el('span', 'cwf-node-status cwf-node-model', node.model));
        // 正在做什么直接落在节点条上：不用先点中一步才知道它在忙什么。
        if (node.activity) item.append(el('span', 'cwf-node-activity', node.activity));
        item.onclick = () => {
          if (!open || open.selected === node.nodeId) return;
          open.selected = node.nodeId;
          // 切步骤时收起已打开的会话，回到新步骤的详情。
          open.session = null;
          open.sessionRequest++;
          paintPanel();
        };
        return item;
      };
      for (const wave of nodeWaves(nodes)) {
        if (wave.length === 1) {
          strip.append(makeItem(wave[0]));
        } else {
          const group = el('div', 'cwf-parallel');
          group.append(el('span', 'cwf-parallel-label', `同时执行 ${wave.length} 步`));
          const inner = el('div', 'cwf-parallel-nodes');
          inner.append(...wave.map(makeItem));
          group.append(inner);
          strip.append(group);
        }
      }
      body.append(strip);
      // 参与者会话只读打开：有会话就看会话，返回后回到步骤详情。
      if (open.session) {
        const sessionNode = nodes.find((node) => node.nodeId === open.session.nodeId) || selected;
        body.append(sessionView(open.session, sessionNode));
      } else if (selected) {
        body.append(nodeDetail(selected));
      }
    }
    const messages = Array.isArray(view.messages) ? view.messages : [];
    if (messages.length) body.append(messageList(view, messages));
    dialogBody.replaceChildren(body);
  }

  function nodeDetail(node) {
    const card = el('section', 'cwf-card');
    const head = el('div', 'cwf-card-head');
    head.append(el('strong', null, node.title || '步骤'), el('span', 'cwf-node-status', NODE_STATUS[node.status] || node.status || ''));
    if (node.model) head.append(el('span', 'cwf-meta cwf-node-model', node.model));
    if (node.threadId) {
      const open = button('打开会话', () => openSession(node.nodeId), 'text-button cwf-open-session');
      open.setAttribute('aria-label', `打开${node.title || '步骤'}的会话记录`);
      head.append(open);
    }
    card.append(head);
    if (node.activity) card.append(el('p', 'cwf-meta', '正在：' + node.activity));
    if (node.instruction) {
      const instruction = el('div', 'cwf-md');
      instruction.append(markdownNode(node.instruction));
      card.append(instruction);
    }
    if (node.acceptance) card.append(el('p', 'cwf-meta', '验收：' + node.acceptance));
    if (node.error) {
      const error = el('div', 'cwf-md cwf-error');
      error.append(markdownNode(node.error));
      card.append(error);
    }
    if (node.output) {
      const details = el('details', 'cwf-output');
      details.append(el('summary', null, '查看输出'));
      const output = el('div', 'cwf-md');
      output.append(markdownNode(node.output));
      details.append(output);
      card.append(details);
    }
    return card;
  }

  function messageList(view, messages) {
    const nodes = new Map((view.nodes || []).map((node) => [node.nodeId, node]));
    const name = (id) => nodes.get(id)?.title || id || '未知步骤';
    const section = el('section', 'cwf-card cwf-messages');
    const head = el('div', 'cwf-card-head');
    head.append(el('strong', null, '协作消息'), el('span', 'cwf-meta', messages.length + ' 条'));
    section.append(head);
    const list = el('ol', 'cwf-message-list');
    list.append(...messages.map((message) => {
      const item = el('li', 'cwf-message');
      const route = el('div', 'cwf-route');
      route.append(el('b', null, name(message.from)), el('span', 'cwf-arrow', '→'), el('b', null, name(message.to)));
      const body = el('div', 'cwf-md');
      body.append(markdownNode(message.text || ''));
      item.append(route, body);
      return item;
    }));
    section.append(list);
    return section;
  }

  function reset() {
    request++;
    unchanged = 0;
    stopPoll();
    stopPanel();
    workflows = [];
    threadId = '';
    signature = '';
    paintEntry();
    paintDock();
  }

  return {render, changed, reset, close: () => { if (dialog?.open) dialog.close(); }};
}
