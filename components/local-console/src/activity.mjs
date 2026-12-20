// 全局活动：一个页面回答「这台机器上现在有什么在跑」。
//
// 三个来源各自已有真实投影，这里只归并，不新造状态：
//   - ZCode 动态工作流：src/workflows.mjs 的 listActiveWorkflows 读 dwf_* 表；
//   - WorkflowStudio 运行：src/workflow-studio.mjs 的 projectActivity/projectRuns；
//   - 普通会话：网关 /api/threads?filter=running（SidebarStatusCache 判定）；
//   - 跨项目通信：网关 /api/cross-harness/peer-grants。
//
// Token 只报实测值。ZCode 的 actor 重试共用一份上下文，所以按 actor 取最大
// 值再求和（listActiveWorkflows 里做）；WorkflowStudio 和普通会话没有可靠的
// 单次实测值，留空而不是用别的口径凑数。
import {listActiveWorkflows, readWorkflowRun} from './workflows.mjs';

const statusOrder = ['waiting_approval', 'running', 'pending'];

function displayProjectPath(value) {
  const normalized = String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (normalized.toUpperCase().startsWith('//?/UNC/')) return '//' + normalized.slice(8);
  return normalized.startsWith('//?/') ? normalized.slice(4) : normalized;
}

function projectKey(value) {
  return displayProjectPath(value).toLowerCase();
}

function projectName(value) {
  const parts = displayProjectPath(value).split('/');
  return parts.at(-1) || String(value || '');
}

async function zcodeEntries() {
  let runs;
  try {
    runs = await listActiveWorkflows({limit: 30});
  } catch {
    return [];
  }
  return runs.map((run) => ({
    source: 'zcode',
    id: run.id,
    project: projectName(run.cwd) || '未标注项目',
    projectPath: run.cwd || '',
    title: run.name,
    status: run.status,
    tokens: run.tokens,
    current: run.current?.actor || '',
    model: run.current?.model || '',
    actor: run.current?.actor || '',
    harness: 'zcode',
    steps: run.steps,
    updatedAt: run.updatedAt || null,
    runId: run.id,
    workflowId: '',
    sessionId: run.sessionId || '',
  }));
}

async function studioEntries(studio) {
  if (!studio) return [];
  let activity;
  try {
    activity = studio.projectActivity(200);
  } catch {
    return [];
  }
  const entries = [];
  for (const project of activity.projects || []) {
    let runs = [];
    try {
      runs = studio.projectRuns(project.projectPath);
    } catch {
      runs = [];
    }
    for (const run of runs) {
      const nodes = run.nodes || [];
      const active = nodes.filter((node) => node.status === 'running' || node.status === 'waiting_approval');
      const current = active.find((node) => node.status === 'waiting_approval') || active[0] || null;
      entries.push({
        source: 'studio',
        id: run.id,
        project: projectName(run.projectPath || project.projectPath),
        projectPath: run.projectPath || project.projectPath,
        title: run.definition?.title || run.goal || projectName(run.projectPath || ''),
        status: current?.status === 'waiting_approval' ? 'waiting_approval' : run.status,
        tokens: null,
        current: current ? current.title : '',
        model: current?.model || '',
        actor: '',
        steps: {
          done: run.progress?.done || 0,
          total: run.progress?.total || nodes.length,
          running: active.length,
          failed: nodes.filter((node) => node.status === 'failed').length,
        },
        updatedAt: Date.parse(run.updatedAt || '') || null,
        runId: run.id,
        workflowId: run.workflowId,
        sessionId: run.nodes?.find((node) => node.threadId)?.threadId || '',
        nodeThreadIds: nodes.map((node) => node.threadId).filter(Boolean),
      });
    }
  }
  return entries;
}

/**
 * 普通会话：只取运行中的。状态由网关 SidebarStatusCache 给出，控制台只转发。
 * 读不到就留空，不用「最近更新」之类的东西冒充在跑。
 */
async function sessionEntries(transport) {
  if (typeof transport !== 'function') return [];
  const [threadsResult, peersResult] = await Promise.allSettled([
    transport('/api/threads?filter=running&limit=60&subagents=running&activity=1'),
    transport('/api/cross-harness/peer/live'),
  ]);
  const payload = threadsResult.status === 'fulfilled' ? threadsResult.value : null;
  const peers = peersResult.status === 'fulfilled' ? peersResult.value?.sessions : null;
  const peerIds = new Set((Array.isArray(peers) ? peers : []).map((peer) => peer.sessionId).filter(Boolean));
  const threads = Array.isArray(payload?.threads) ? payload.threads : [];
  return threads
    .filter((thread) => thread && thread.id && thread.status === 'running')
    .map((thread) => ({
      source: 'thread',
      id: thread.id,
      project: projectName(thread.projectPath || '') || '未标注项目',
      projectPath: thread.projectPath || '',
      title: thread.title || thread.id,
      status: 'running',
      tokens: typeof thread.tokens === 'number' && thread.tokens > 0 ? thread.tokens : null,
      current: '',
      model: thread.model || '',
      actor: '',
      harness: thread.harness || '',
      steps: null,
      updatedAt: Date.parse(thread.updatedAt || '') || null,
      runId: '',
      sessionId: thread.id,
      ...(peerIds.has(thread.id) ? {peerAvailable: true} : {}),
    }));
}

/** 已建立、未撤销的跨项目授权。消息留到点开时再读。 */
async function peerGrants(transport) {
  if (typeof transport !== 'function') return [];
  let payload;
  try {
    payload = await transport('/api/cross-harness/peer-grants');
  } catch {
    return [];
  }
  const grants = Array.isArray(payload?.grants) ? payload.grants : [];
  return grants.filter((grant) => grant && grant.id && !grant.revokedAt).map((grant) => ({
    id: grant.id,
    leftProject: projectName(grant.leftProject),
    rightProject: projectName(grant.rightProject),
    leftTaskId: grant.leftId,
    rightTaskId: grant.rightId,
    maxMessages: Number(grant.maxMessages) || 0,
    createdAt: grant.createdAt || '',
  }));
}

/**
 * 首屏聚合。只返回运行中的条目摘要；消息体、节点明细和 peer 问答都在
 * 用户选中某一条之后再读。
 */
export async function readActivity({studio, transport} = {}) {
  const [zcode, studioRows, sessions, grants] = await Promise.all([
    zcodeEntries(), studioEntries(studio), sessionEntries(transport), peerGrants(transport),
  ]);
  const knownSessions = new Set([
    ...zcode.map((entry) => entry.sessionId),
    ...studioRows.flatMap((entry) => entry.nodeThreadIds),
  ].filter(Boolean));
  const standaloneSessions = sessions.filter((entry) => !knownSessions.has(entry.sessionId));
  const entries = [...zcode, ...studioRows.map(({nodeThreadIds, ...entry}) => entry), ...standaloneSessions];
  const groups = new Map();
  for (const entry of entries) {
    const key = projectKey(entry.projectPath) || 'unlabeled';
    if (!groups.has(key)) {
      groups.set(key, {project: entry.project || '未标注项目', projectPath: displayProjectPath(entry.projectPath), entries: []});
    }
    groups.get(key).entries.push(entry);
  }
  const projects = [...groups.values()]
    .map((group) => ({
      ...group,
      entries: group.entries.sort((left, right) =>
        (statusOrder.indexOf(left.status) - statusOrder.indexOf(right.status))
        || Number(right.updatedAt || 0) - Number(left.updatedAt || 0)),
    }))
    .sort((left, right) => Number(right.entries[0]?.updatedAt || 0) - Number(left.entries[0]?.updatedAt || 0));

  return {
    projects,
    counts: {
      running: entries.length,
      zcode: zcode.length,
      studio: studioRows.length,
      threads: standaloneSessions.length,
    },
    peerGrants: grants,
    readAt: Date.now(),
  };
}

function peerView(row) {
  return {
    id: row.id || row.messageId,
    from: row.from || row.senderTaskId || '',
    to: row.to || row.targetTaskId || '',
    ...(row.senderLabel ? {fromName: row.senderLabel} : {}),
    ...(row.targetLabel ? {toName: row.targetLabel} : {}),
    ...(row.state ? {state: row.state} : {}),
    text: typeof row.text === 'string' ? row.text : '',
    createdAt: row.createdAt || '',
    ...(row.replyTo ? {replyTo: row.replyTo} : {}),
  };
}

/**
 * 选中一条活动后再读。
 *
 * ZCode 的 peer 问答是运行里已投递的消息：改写后的 runDetail 会带上网关的
 * workflow-run peer-messages，这里按节点名映射成可读问答。没有就留空。
 */
export async function readActivityDetail({studio, transport, source, id, gatewayOrigin = ''} = {}) {
  if (!id) throw Error('缺少活动 ID');
  if (source === 'zcode') {
    const detail = await readWorkflowRun(id);
    if (!detail) throw Error('工作流运行不存在');
    const names = new Map((detail.actors || []).map((actor) => [actor.siteId + '#' + actor.ordinal, actor.name]));
    const models = new Map((detail.actors || []).filter((actor) => actor.model).map((actor) => [actor.name, actor.model]));
    const nodes = detail.nodes || [];
    return {
      source,
      id,
      title: detail.name,
      status: detail.status,
      projectPath: detail.cwd || '',
      tokens: detail.spentTokens || null,
      nodes: nodes.map((node) => ({
        id: node.siteId + '#' + node.ordinal,
        title: names.get(node.siteId + '#' + node.ordinal) || node.actor || `步骤 ${node.ordinal}`,
        model: node.actor ? models.get(node.actor) || '' : '',
        status: node.status,
        activity: node.error || '',
      })),
      // ZCode 的 dwf 表没有 peer 消息；它记录的是引擎自己写的过程日志，
      // 这就是这条运行真实发生过的事，不另外拼一段对话。
      peerMessages: [],
      events: (detail.events || []).flatMap((event) => {
        const text = typeof event.payload?.message === 'string' ? event.payload.message : '';
        if (!text.trim()) return [];
        return [{kind: event.kind, text, at: event.at}];
      }).slice(-40),
    };
  }
  if (source === 'studio') {
    if (!studio) throw Error('工作流服务不可用');
    const detail = await studio.runDetail(id);
    const nodes = detail.nodes || [];
    const titleOf = new Map(nodes.map((node) => [node.nodeId, node.title]));
    return {
      source,
      id,
      title: detail.definition?.title || detail.goal || detail.id,
      status: detail.status,
      projectPath: detail.projectPath || '',
      tokens: null,
      nodes: nodes.map((node) => ({
        id: node.nodeId,
        title: node.title,
        model: node.model,
        status: node.status,
        activity: node.activity || node.error || '',
      })),
      // handoff 与 peer 消息都在同一条 messages 里，按 from/to 换算成名称。
      peerMessages: (detail.messages || []).map((message) => ({
        ...peerView(message),
        fromName: titleOf.get(message.from) || message.from,
        toName: titleOf.get(message.to) || message.to,
      })),
      events: [],
    };
  }
  if (source === 'thread') {
    let peerMessages = [];
    if (typeof transport === 'function') {
      try {
        const payload = await transport('/api/cross-harness/peer/activity?sessionId=' + encodeURIComponent(id));
        peerMessages = (Array.isArray(payload?.messages) ? payload.messages : []).map(peerView);
      } catch (error) {
        if (error.status !== 404) throw error;
      }
    }
    return {
      source,
      id,
      title: '',
      status: 'running',
      projectPath: '',
      tokens: null,
      nodes: [],
      peerMessages,
      events: [],
      openPath: gatewayOrigin + '/console#thread=' + encodeURIComponent(id),
    };
  }
  throw Error('未知的活动来源');
}

/** 单条跨项目授权的真实消息。 */
export async function readPeerGrant(transport, grantId, limit = 24) {
  if (!/^[0-9a-fA-F-]{8,64}$/.test(String(grantId || ''))) throw Error('通信授权 ID 无效');
  if (typeof transport !== 'function') throw Error('网关未连接');
  const payload = await transport('/api/cross-harness/peer-grants/' + encodeURIComponent(grantId) + '/messages?limit=' + Math.max(1, Math.min(100, Number(limit) || 24)));
  return {messages: (Array.isArray(payload?.messages) ? payload.messages : []).map(peerView)};
}

export {projectName, projectKey};
