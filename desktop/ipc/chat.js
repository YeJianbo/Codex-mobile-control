const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const {createHuddleStreamSession} = require('../dsh-app/huddle-stream.js');

const androidActions = [
  require('../dsh-app/android-session.cjs'),
  require('../dsh-app/android-files.cjs'),
  require('../dsh-app/android-settings.cjs'),
];
const CHAT_API_ALLOWLIST = [
  /^\/health$/,
  // Pinned-ID read for the adapter's scope pin fill (GET only, exact shape):
  // the renderer never receives the gateway token and only learns the
  // native pinned thread ids, whose rows it then fetches via /api/threads.
  /^\/api\/sidebar\/pins$/,
  // Project directory listing for the native right-rail file tree: the
  // adapter resolves the session's authorized project first, and the
  // gateway route itself enforces project containment + realpath checks.
  /^\/api\/projects\/[a-zA-Z0-9_-]+\/files(\?.*)?$/,
  // Interactive terminal history read for the native attach snapshot:
  // the adapter filters by its own gateway session id server-side data
  // is only already-published terminal output text.
  /^\/api\/terminal\/history(\?.*)?$/,
  /^\/api\/threads(\?|$)/,
  /^\/api\/threads\/search\?q=[^&#]{1,4320}&limit=20(?:&agent=[a-zA-Z0-9_-]{1,40})?$/,
  /^\/api\/threads\/[^/]+\/events(\?|$)/,
  // Visible cross-harness task status reads for creation cards: the DSH
  // adapter polls only task ids already named by a receipt in the open
  // timeline, UUID shape + parent scope, consume=0 so a status read never
  // consumes the completion notification. GET only, exact shape.
  /^\/api\/subagents\/tasks\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\?parentId=(?:[A-Za-z0-9:_-]|%3A){1,128}&consume=0$/,
  // On-demand activity details for expanded tool cards (group/eventIds ->
  // full tool events incl. raw file.changed diffs). Read-only and
  // thread-scoped server-side; the adapter fetches only the expanded
  // call's own group after its session-scope check.
  /^\/api\/threads\/[a-zA-Z0-9_-]{1,100}\/activity(\?|$)/,
  /^\/api\/projects$/,
  /^\/api\/models(\?|$)/,
  /^\/api\/usage\?threadId=[a-zA-Z0-9_-]{1,100}&tokensOnly=1$/,
  /^\/api\/threads\/[a-zA-Z0-9_-]{1,100}\/usage\?contextOnly=1$/,
  // Gateway followup queue read for the adapter's next-turn inbox mirror:
  // thread-scoped, GET only here (exact shape); queue writes are the
  // THREAD_QUEUE_* routes below with strict body checks.
  /^\/api\/threads\/[a-zA-Z0-9_-]{1,100}\/queue$/,
  // @cmc/activity plugin reads (sidebar footer popover): the gateway's
  // global-activity projection only — summary, one selected entry's
  // detail, and one peer grant's messages. Fixed shapes, GET only (the
  // handler below gates on method), no writes and no other console routes.
  /^\/api\/console-management\/activity$/,
  /^\/api\/console-management\/activity\/detail\?source=(?:zcode|studio|thread)&id=[A-Za-z0-9_-]{1,160}$/,
  /^\/api\/console-management\/activity\/peer-grant\?grantId=[0-9a-fA-F-]{8,64}$/,
  // @cmc/workflow-studio plugin reads (sidebar footer popover): workflow
  // list, per-workflow run instances, and one selected run's detail.
  // Fixed shapes, GET only here; run actions go through
  // WORKFLOW_RUN_ACTION_ROUTE below with strict body checks.
  /^\/api\/console-management\/workflow-studio\/workflows$/,
  /^\/api\/console-management\/workflow-studio\/runs\?workflowId=[A-Za-z0-9_-]{1,160}(?:&limit=\d{1,3})?$/,
  /^\/api\/console-management\/workflow-studio\/runs\/detail\?runId=[A-Za-z0-9_-]{1,160}$/,
  // @cmc/assistant（Dot）编排焦点只读快照：台账投影，GET-only，无派发。
  /^\/api\/console-management\/workflow-studio\/orchestration(\?limit=\d{1,3})?$/,
  // @cmc/workflow-studio dag orchestration reads only: catalog, run list and
  // one run's detail. Writes go through DAG_START_ROUTE / DAG_STOP_ROUTE
  // below with strict body checks; build/test/verify nodes carry no command
  // fields (server-side fixed presets only).
  /^\/api\/console-management\/workflow-studio\/dag\/catalog$/,
  /^\/api\/console-management\/workflow-studio\/dag\/runs$/,
  /^\/api\/console-management\/workflow-studio\/dag\/detail\?runId=[A-Za-z0-9_-]{1,160}$/,
  // @cmc/workflow-studio 定时任务列表只读：无参数或单个 harness 枚举，
  // 与 server/src/index.ts 的 automationHarness 一致。targets 读走
  // validateAutomationTargetsPath 专用校验（参数任意顺序、去重），写走下方
  // AUTOMATION_* 路由与严格 body 校验，不经此白名单。
  /^\/api\/automations(?:\?harness=(?:codex|claude|antigravity|agy-desktop|grok|deepseek|hermes|opencode|zcode|pi|commandcode|acp))?$/,
  // @cmc/huddle plugin reads (sidebar footer dialog): the shared huddle
  // snapshot and one selected group's cursor-paged events only. Fixed
  // shapes, GET only here; group/message/role/respond/delegate writes go
  // through HUDDLE_* / CROSS_HARNESS_TASK routes below with strict body
  // checks. Group and agent ids may carry workflow:<run>:<node> colons.
  /^\/api\/console-management\/huddle\/state$/,
  /^\/api\/console-management\/huddle\/groups\/(?:[A-Za-z0-9:_-]|%3A){1,200}\/events\?limit=\d{1,3}(?:&cursor=(?:[A-Za-z0-9:_.-]|%[0-9A-Fa-f]{2}){1,200})?$/,
  // Agent Hive room reads (split-work board, blind rounds, seat policies,
  // pending proposals, and scoped approval rules): fixed shapes, GET only.
  /^\/api\/console-management\/huddle\/groups\/(?:[A-Za-z0-9:_-]|%3A){1,200}\/(?:tasks|blind-rounds|policies)$/,
  /^\/api\/console-management\/huddle\/proposals(?:\?status=(?:pending|approved|rejected))?$/,
  /^\/api\/console-management\/huddle\/approval-rules(?:\?groupId=(?:[A-Za-z0-9:_-]|%3A){1,200})?$/,
  // @cmc/huddle cross-handoff receipts by client-known requestId only;
  // the POST create goes through CROSS_HANDOFF_ROUTE below with strict
  // body checks. Both stay loopback-only enforced server-side.
  /^\/api\/cross-harness\/handoffs\/[\w-]{1,160}$/,
  // Cross-handoff target catalog: same catalog validateTargetModel uses.
  /^\/api\/cross-harness\/models(?:\?refresh=1)?$/,
  /^\/api\/mobile-management\/huddle\/settings$/,
  // @cmc/huddle concurrency settings read (native right panel, first
  // expand only): fixed shape, GET only here; the save POST goes through
  // CROSS_HARNESS_CONCURRENCY_POLICY_ROUTE below with an exact body check.
  /^\/api\/cross-harness\/concurrency$/,
  // Remote-MCP delegate tasks (协作台「远程 MCP 任务」tab): one paged,
  // read-only list (limit + opaque cursor). The renderer loads the first
  // page on tab entry only and pages on explicit click; opening one
  // selected session reuses the existing chat routes, never this list.
  /^\/api\/console-management\/huddle\/remote-mcp-tasks\?limit=\d{1,3}(?:&cursor=(?:[A-Za-z0-9:_.|~-]|%[0-9A-Fa-f]{2}){1,512})?$/,
  // Huddle peer conversations for one session (协作台会话列表): read-only
  // peer summary or one counterpart's messages, fixed param order with
  // peerId/cursor in either order. Ids are caller-encoded session/task ids.
  /^\/api\/console-management\/huddle\/conversations\?sessionId=[\w:%.~-]{1,768}&limit=\d{1,3}(?:&peerId=[\w:%.~-]{1,768}(?:&cursor=[\w:%.~-]{1,512})?|&cursor=[\w:%.~-]{1,512}(?:&peerId=[\w:%.~-]{1,768})?)?$/,
  /^\/api\/console-management\/huddle\/changes\?sessionId=[\w:%.~-]{1,768}&limit=\d{1,3}(?:&before=[a-f0-9]{40})?(?:&agentId=[\w:%.~-]{1,768})?(?:&file=[\w.%+!~*'()-]{1,4096})?$/,
  /^\/api\/console-management\/huddle\/changes\/[a-f0-9]{40}\?sessionId=[\w:%.~-]{1,768}$/,
  // @cmc/overview + @cmc/usage + @cmc/model-accounts + @cmc/assistant
  // reads (stage-2 management plugins): exact shapes only, GET here;
  // their writes go through the MANAGEMENT_PLUGIN_* routes below with
  // strict body checks. Personal-assistant task ids are caller-stable.
  /^\/api\/console-management\/state$/,
  /^\/api\/console-management\/harnesses\/health$/,
  /^\/api\/console-management\/quota-overview(\?(?:source=all|catalog=1))?$/,
  /^\/api\/console-management\/model-accounts$/,
  /^\/api\/console-management\/model-accounts\?editable=1(?:&refresh=1)?$/,
  /^\/api\/console-management\/model-accounts\/oauth$/,
  /^\/api\/console-management\/personal-assistant\/tasks$/,
  /^\/api\/console-management\/personal-assistant\/tasks\/[a-zA-Z0-9_-]{8,100}$/,
  // @cmc community plugin tools via the embedded cordis host (stage 4):
  // list is GET here; calls go through DSH_PLUGIN_CALL_ROUTE below.
  /^\/api\/dsh-plugins\/tools$/,
];
// @cmc/workflow-studio node actions only: stop / retry / approve-or-answer
// the selected run. Body fields are validated in the chat:api handler.
const WORKFLOW_RUN_ACTION_ROUTE = /^\/api\/console-management\/workflow-studio\/runs\/(?:stop|retry|approve|continue)$/;
// @cmc/workflow-studio explicit start only: one saved workflow per click,
// sent with the workflow's bound project (expectedProjectPath, "" =
// projectless) for the console to verify, plus a caller-stable requestId
// it deduplicates on. No permission field: the workflow's saved
// permission and the existing approval flow apply unchanged.
const WORKFLOW_START_ROUTE = /^\/api\/console-management\/workflow-studio\/runs\/start$/;
// @cmc/workflow-studio dag orchestration writes only: start one run from a
// catalog parent with per-type node bodies, or stop one run by id. Node keys
// are whitelisted per type in validateDagStartBody (no command/cwd/env keys
// can pass); the gateway re-validates parents, models, types and cycles.
const DAG_START_ROUTE = /^\/api\/console-management\/workflow-studio\/dag\/start$/;
const DAG_STOP_ROUTE = /^\/api\/console-management\/workflow-studio\/dag\/stop$/;
// dag-validate:start
const DAG_NODE_TYPES = new Set(['agent', 'diff', 'condition', 'barrier', 'handoff', 'build', 'test', 'verify']);
const DAG_NODE_KEYS = {
  agent: ['id', 'type', 'dependsOn', 'label', 'model', 'effort', 'text', 'contextMode', 'paths', 'summary'],
  diff: ['id', 'type', 'dependsOn', 'label', 'text', 'paths', 'summary'],
  condition: ['id', 'type', 'dependsOn', 'label', 'condition', 'summary'],
  barrier: ['id', 'type', 'dependsOn', 'label', 'mode', 'summary'],
  handoff: ['id', 'type', 'dependsOn', 'label', 'summary', 'paths'],
  build: ['id', 'type', 'dependsOn', 'label', 'summary'],
  test: ['id', 'type', 'dependsOn', 'label', 'summary'],
  verify: ['id', 'type', 'dependsOn', 'label', 'summary'],
};
function dagIdOk(value) { return typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value); }
function dagLooseIdOk(value) { return typeof value === 'string' && value.trim().length >= 1 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value); }
function dagTextOk(value, max, required, multiline) {
  const control = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  return typeof value === 'string' && value.length <= max && !control.test(value) && (!required || value.trim().length >= 1);
}
function dagConditionOk(condition) {
  if (!condition || typeof condition !== 'object' || Array.isArray(condition)) return false;
  const keys = Object.keys(condition);
  if (!keys.every((key) => ['field', 'equals', 'gt'].includes(key)) || !keys.includes('field')) return false;
  const hasEquals = Object.hasOwn(condition, 'equals');
  const hasGt = Object.hasOwn(condition, 'gt');
  if (hasEquals === hasGt) return false;
  if (!['success', 'exitCode', 'diffStat.filesChanged', 'status'].includes(condition.field)) return false;
  if (hasGt) return typeof condition.gt === 'number' && Number.isFinite(condition.gt);
  return typeof condition.equals === 'boolean'
    || (typeof condition.equals === 'number' && Number.isFinite(condition.equals))
    || (typeof condition.equals === 'string' && condition.equals.length <= 256 && !/[\u0000-\u001f\u007f]/.test(condition.equals));
}
function dagNodeOk(node, ids) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  const keys = Object.keys(node);
  if (!DAG_NODE_TYPES.has(node.type) || !keys.includes('id') || !keys.includes('type')) return false;
  if (!keys.every((key) => DAG_NODE_KEYS[node.type].includes(key))) return false;
  if (!dagIdOk(node.id) || ids.has(node.id)) return false;
  ids.add(node.id);
  if (node.label !== undefined && !dagTextOk(node.label, 120, false)) return false;
  if (node.summary !== undefined && !dagTextOk(node.summary, 8000, false, true)) return false;
  if (node.text !== undefined && !dagTextOk(node.text, 200000, true, true)) return false;
  if (node.type === 'agent') {
    if (!dagTextOk(node.text, 200000, true, true) || /^\/goal\s/i.test(node.text.trim())) return false;
    if (typeof node.model !== 'string' || !node.model.trim() || node.model.length > 512 || /\s/.test(node.model)) return false;
  }
  if (node.type === 'handoff' && !dagTextOk(node.summary, 8000, true, true)) return false;
  if (node.type === 'condition' && !dagConditionOk(node.condition)) return false;
  if (node.effort !== undefined && !dagTextOk(node.effort, 80, false)) return false;
  if (node.effort !== undefined && node.model === undefined) return false;
  if (node.contextMode !== undefined && !['none', 'handoff', 'selective'].includes(node.contextMode)) return false;
  if (node.mode !== undefined && !['all_success', 'all_settled', 'any_success'].includes(node.mode)) return false;
  if (node.paths !== undefined && (!Array.isArray(node.paths) || node.paths.length > 32 || node.paths.some((p) => !dagTextOk(p, 1024, true)))) return false;
  if (Array.isArray(node.paths) && new Set(node.paths.map((p) => p.trim())).size !== node.paths.length) return false;
  if (node.contextMode === 'selective' && (!Array.isArray(node.paths) || node.paths.length < 1)) return false;
  const deps = node.dependsOn === undefined ? [] : node.dependsOn;
  if (!Array.isArray(deps) || deps.length > 64) return false;
  if (new Set(deps).size !== deps.length) return false;
  if (!deps.every((dep) => dagIdOk(dep) && dep !== node.id)) return false;
  if (node.type === 'condition' && deps.length !== 1) return false;
  if (node.type === 'barrier' && !deps.length) return false;
  return true;
}
function dagGraphHasCycle(nodes) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const state = new Map();
  const visit = (id) => {
    if (state.get(id) === 1) return true;
    if (state.get(id) === 2) return false;
    state.set(id, 1);
    for (const dep of byId.get(id)?.dependsOn || []) if (byId.has(dep) && visit(dep)) return true;
    state.set(id, 2);
    return false;
  };
  return nodes.some((node) => visit(node.id));
}
function validateDagStartBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  if (keys.length < 3 || keys.length > 6 || !keys.every((key) => ['parentId', 'requestId', 'title', 'wakeOn', 'nodes', 'autoAccept'].includes(key))) return false;
  if (!keys.includes('parentId') || !keys.includes('requestId') || !keys.includes('nodes')) return false;
  if (!dagLooseIdOk(body.parentId)) return false;
  if (typeof body.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(body.requestId)) return false;
  if (body.title !== undefined && !dagTextOk(body.title, 200, false)) return false;
  if (body.wakeOn !== undefined && !['each', 'all'].includes(body.wakeOn)) return false;
  if (body.autoAccept !== undefined && typeof body.autoAccept !== 'boolean') return false;
  if (!Array.isArray(body.nodes) || body.nodes.length < 1 || body.nodes.length > 64) return false;
  const ids = new Set();
  if (!body.nodes.every((node) => dagNodeOk(node, ids))) return false;
  if (!body.nodes.every((node) => (node.dependsOn || []).every((dep) => ids.has(dep)))) return false;
  return !dagGraphHasCycle(body.nodes);
}
function validateDagStopBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  return keys.length === 1 && keys[0] === 'runId' && dagLooseIdOk(body.runId);
}
// dag-validate:end
// @cmc/huddle writes only: create/dissolve a manual room, patch members,
// post one group message, declare an agent role, or answer one pending
// interaction back to its owning host. Every body field is validated in
// the chat:api handler (exact key sets, id charsets, size caps).
const HUDDLE_GROUPS_ROUTE = /^\/api\/console-management\/huddle\/groups$/;
const HUDDLE_GROUP_ROUTE = /^\/api\/console-management\/huddle\/groups\/(?:[A-Za-z0-9:_-]|%3A){1,200}$/;
const HUDDLE_MEMBERS_ROUTE = /^\/api\/console-management\/huddle\/groups\/(?:[A-Za-z0-9:_-]|%3A){1,200}\/members$/;
const HUDDLE_MESSAGE_ROUTE = /^\/api\/console-management\/huddle\/groups\/(?:[A-Za-z0-9:_-]|%3A){1,200}\/message$/;
const HUDDLE_TASKS_ROUTE = /^\/api\/console-management\/huddle\/groups\/(?:[A-Za-z0-9:_-]|%3A){1,200}\/tasks$/;
const HUDDLE_TASK_CLAIM_ROUTE = /^\/api\/console-management\/huddle\/groups\/(?:[A-Za-z0-9:_-]|%3A){1,200}\/tasks\/[A-Za-z0-9_-]{1,128}\/claim$/;
const HUDDLE_TASK_COMPLETE_ROUTE = /^\/api\/console-management\/huddle\/groups\/(?:[A-Za-z0-9:_-]|%3A){1,200}\/tasks\/[A-Za-z0-9_-]{1,128}\/complete$/;
const HUDDLE_BLIND_ROUNDS_ROUTE = /^\/api\/console-management\/huddle\/groups\/(?:[A-Za-z0-9:_-]|%3A){1,200}\/blind-rounds$/;
const HUDDLE_SEAT_POLICY_ROUTE = /^\/api\/console-management\/huddle\/groups\/(?:[A-Za-z0-9:_-]|%3A){1,200}\/members\/(?:[A-Za-z0-9:_-]|%3A){1,200}\/policy$/;
const HUDDLE_PROPOSAL_DECIDE_ROUTE = /^\/api\/console-management\/huddle\/proposals\/[A-Za-z0-9_-]{1,160}\/decide$/;
const HUDDLE_APPROVAL_RULE_ROUTE = /^\/api\/console-management\/huddle\/approval-rules\/[A-Za-z0-9_-]{1,160}$/;
const HUDDLE_DIRECT_MESSAGE_ROUTE = /^\/api\/console-management\/huddle\/direct-message$/;
const HUDDLE_ROLE_ROUTE = /^\/api\/console-management\/huddle\/agents\/(?:[A-Za-z0-9:_-]|%3A){1,200}\/role$/;
const HUDDLE_RESPOND_ROUTE = /^\/api\/console-management\/huddle\/interactions\/(?:[A-Za-z0-9:_-]|%3A){1,200}\/respond$/;
// @cmc/huddle human intervention only: steer/pause/resume/retry/cancel one
// agent through the gateway host port (501 when the host has no adapter).
// Exact body validated in the chat:api handler below.
const HUDDLE_AGENT_ACTION_ROUTE = /^\/api\/console-management\/huddle\/agents\/(?:[A-Za-z0-9:_-]|%3A){1,200}\/action$/;
// @cmc/huddle concurrency settings save only: the three policy caps,
// each a positive integer when present. Exact body validated in the
// chat:api handler below.
const CROSS_HARNESS_CONCURRENCY_POLICY_ROUTE = /^\/api\/cross-harness\/concurrency-policy$/;
// @cmc/huddle /delegate only: the existing cross-harness task chain, sent
// with an existing session as parent. Strict body below; the gateway
// still enforces its own loopback-only caller check.
const CROSS_HARNESS_TASK_ROUTE = /^\/api\/cross-harness\/tasks$/;
// @cmc/huddle dedicated cross-harness continuation only (not the generic
// delegate chain): source session + target model + caller-stable
// requestId. Strict body below; loopback-only enforced server-side.
const CROSS_HANDOFF_ROUTE = /^\/api\/cross-harness\/handoff-continue$/;
// Native right-rail terminal lifecycle: create under an authorized
// project, then input/resize/stop one gateway PTY session by id. Bodies
// are validated in the chat:api handler; the gateway re-validates
// project containment and session existence server-side. Token stays
// in the main process; no arbitrary shell or cwd is accepted here.
const TERMINAL_SESSION_CREATE_ROUTE = /^\/api\/projects\/[a-zA-Z0-9_-]+\/terminal\/session$/;
const TERMINAL_SESSION_ROUTE = /^\/api\/terminal\/sessions\/[a-zA-Z0-9_-]+\/(input|resize|stop)$/;
// @cmc/huddle read-only preview of the exact text a handoff would carry:
// same local-only surface, no dispatch. Strict body below.
const CROSS_HANDOFF_PREVIEW_ROUTE = /^\/api\/cross-harness\/handoff-preview$/;
// @cmc/usage, @cmc/model-accounts and @cmc/assistant writes only: quota
// refresh, editable channel save/test/models + OAuth start/cancel, and
// Dot coordinate create/continue/stop/approve. Exact bodies validated in
// the chat:api handler; the gateway still enforces its loopback-only
// coordinate check and each write runs exactly once per explicit click.
const QUOTA_REFRESH_ROUTE = /^\/api\/console-management\/quota-overview\/refresh$/;
const MODEL_ACCOUNT_ACTION_ROUTE = /^\/api\/console-management\/model-accounts\/(?:save|test|models)$/;
const MODEL_OAUTH_ACTION_ROUTE = /^\/api\/console-management\/model-accounts\/oauth\/(?:start|cancel)$/;
const ASSISTANT_COORDINATE_ROUTE = /^\/api\/console-management\/personal-assistant\/tasks$/;
const ASSISTANT_TASK_ACTION_ROUTE = /^\/api\/console-management\/personal-assistant\/tasks\/[a-zA-Z0-9_-]{8,100}\/(?:continue|stop|approve)$/;
// @cmc community plugin tool calls only (stage 4 cordis host): one
// registered tool per path segment, body is exactly {args} in the handler.
const DSH_PLUGIN_CALL_ROUTE = /^\/api\/dsh-plugins\/tools\/[A-Za-z][A-Za-z0-9_.-]{0,127}\/call$/;
// @cmc/workflow-studio 定时任务写入：POST 新建、PATCH 编辑、DELETE 删除、
// POST 立即执行。与 server/src/index.ts 的 /api/automations 路由同形；
// id 沿用列表返回的实际形状——Codex 原生 id 与 gateway-<uuid>，以及
// zcode:/deepseek: 前缀原生 id（encodeURIComponent 编码为 zcode%3A…）。
// body 字段镜像服务端 automationEdit/automationScheduleSchema 的 strict
// 形状，逐字段在下方校验函数复核，并发与目标会话存在性仍由网关判定。
const AUTOMATION_CREATE_ROUTE = /^\/api\/automations$/;
const AUTOMATION_ITEM_ROUTE = /^\/api\/automations\/(?:[A-Za-z0-9:_-]|%3A){1,200}$/;
const AUTOMATION_RUN_ROUTE = /^\/api\/automations\/(?:[A-Za-z0-9:_-]|%3A){1,200}\/run$/;
// automation-validate:start
const AUTOMATION_HARNESSES = new Set(['codex', 'claude', 'antigravity', 'agy-desktop', 'grok', 'deepseek', 'hermes', 'opencode', 'zcode', 'pi', 'commandcode', 'acp']);
const STATISTICS_BASE = '/api/mobile-management/statistics/';
const STATISTICS_FIELDS = new Map([
  ['tokens', ['range', 'from', 'to', 'source', 'pricing', 'model', 'tier', 'effort']],
  ['requests', ['range', 'from', 'to', 'source', 'pricing', 'model', 'purpose', 'protocol', 'cursor', 'limit']],
  ['activity', ['range', 'from', 'to', 'source', 'view']],
  ['speed', ['range', 'from', 'to', 'source', 'model', 'provider', 'detail']],
  ['accounts', []],
  ['quota', ['range', 'from', 'to', 'account', 'days']],
  ['quotas/history', ['source', 'days', 'accountId']],
  ['request-retention', []],
  ['subagent-retention', []],
]);

function validateStatisticsPath(target) {
  if (!target.startsWith(STATISTICS_BASE) || target.length > 32768 || target.includes('#')) return false;
  const [route, query, extra] = target.slice(STATISTICS_BASE.length).split('?');
  const fields = STATISTICS_FIELDS.get(route);
  if (!fields || extra !== undefined) return false;
  const seen = new Set();
  for (const [key, value] of new URLSearchParams(query)) {
    if (!fields.includes(key) || seen.has(key) || value.length > (key === 'cursor' ? 8192 : 500) || /[\x00-\x1f]/.test(value)) return false;
    seen.add(key);
  }
  return true;
}

function validateAutomationTargetsPath(target) {
  if (typeof target !== 'string') return false;
  const queryStart = target.indexOf('?');
  const pathname = queryStart === -1 ? target : target.slice(0, queryStart);
  if (pathname !== '/api/automations/targets') return false;
  if (queryStart === -1 || target.length === queryStart + 1) return true;
  const seen = new Set();
  for (const segment of target.slice(queryStart + 1).split('&')) {
    const eq = segment.indexOf('=');
    if (eq < 1) return false;
    const name = segment.slice(0, eq), value = segment.slice(eq + 1);
    if (seen.has(name)) return false;
    seen.add(name);
    if (name === 'harness') {
      if (!AUTOMATION_HARNESSES.has(value)) return false;
    } else if (name === 'limit') {
      if (!/^\d{1,3}$/.test(value) || Number(value) < 1 || Number(value) > 500) return false;
    } else if (name === 'q') {
      if (value.length > 1800 || !/^[\x21-\x7E]*$/.test(value) || value.includes('#')) return false;
      let decoded;
      try { decoded = decodeURIComponent(value.replaceAll('+', ' ')); }
      catch { return false; }
      if (/[\u0000-\u001f\u007f]/.test(decoded) || decoded.trim().length > 200) return false;
    } else {
      return false;
    }
  }
  return true;
}
function validateAutomationSchedule(schedule) {
  if (!schedule || typeof schedule !== 'object' || Array.isArray(schedule)) return false;
  const keys = Object.keys(schedule), has = (key) => Object.hasOwn(schedule, key);
  if (!keys.includes('frequency') || !keys.includes('interval')) return false;
  if (!keys.every((key) => ['frequency', 'interval', 'at', 'hour', 'minute', 'days'].includes(key))) return false;
  if (!['ONCE', 'MINUTELY', 'HOURLY', 'DAILY', 'WEEKLY'].includes(schedule.frequency)) return false;
  if (!Number.isInteger(schedule.interval) || schedule.interval < 1 || schedule.interval > 10080) return false;
  if (schedule.at !== undefined && (!Number.isInteger(schedule.at) || schedule.at < 1 || schedule.at > 8640000000000000)) return false;
  if (schedule.hour !== undefined && (!Number.isInteger(schedule.hour) || schedule.hour < 0 || schedule.hour > 23)) return false;
  if (schedule.minute !== undefined && (!Number.isInteger(schedule.minute) || schedule.minute < 0 || schedule.minute > 59)) return false;
  if (schedule.days !== undefined && (!Array.isArray(schedule.days) || schedule.days.length < 1 || schedule.days.length > 7
    || !schedule.days.every((day) => ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'].includes(day)))) return false;
  if (schedule.frequency === 'ONCE') {
    return schedule.interval === 1 && has('at') && !has('hour') && !has('minute') && !has('days');
  }
  if (has('at')) return false;
  const calendar = schedule.frequency === 'DAILY' || schedule.frequency === 'WEEKLY';
  if (has('hour') !== has('minute')) return false;
  if (!calendar && (has('hour') || has('days'))) return false;
  if (has('days') && schedule.frequency !== 'WEEKLY') return false;
  if (schedule.frequency === 'WEEKLY' && has('hour') && !(Array.isArray(schedule.days) && schedule.days.length)) return false;
  return true;
}
function validateAutomationEditBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  if (keys.length < 1 || keys.length > 7) return false;
  if (!keys.every((key) => ['name', 'prompt', 'status', 'threadId', 'model', 'effort', 'schedule'].includes(key))) return false;
  if (body.name !== undefined && (typeof body.name !== 'string' || body.name.trim().length < 1 || body.name.trim().length > 200 || /[\u0000-\u001f\u007f]/.test(body.name))) return false;
  if (body.prompt !== undefined && (typeof body.prompt !== 'string' || body.prompt.trim().length < 1 || body.prompt.trim().length > 200000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body.prompt))) return false;
  if (body.status !== undefined && !['ACTIVE', 'PAUSED'].includes(body.status)) return false;
  if (body.threadId !== undefined && (typeof body.threadId !== 'string' || !/^[A-Za-z0-9:_.\-]{1,160}$/.test(body.threadId))) return false;
  if (body.model !== undefined && (typeof body.model !== 'string' || body.model.trim().length < 1 || body.model.trim().length > 2000 || /[\u0000-\u0020\u007f]/.test(body.model))) return false;
  if (body.effort !== undefined && (typeof body.effort !== 'string' || body.effort.length > 100 || /[\u0000-\u001f\u007f]/.test(body.effort))) return false;
  if (body.schedule !== undefined && !validateAutomationSchedule(body.schedule)) return false;
  return true;
}
function validateAutomationRunBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  return keys.length === 2 && keys.includes('requestId') && keys.includes('expectedUpdatedAt')
    && typeof body.requestId === 'string' && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(body.requestId)
    && Number.isSafeInteger(body.expectedUpdatedAt) && body.expectedUpdatedAt >= 0;
}
// automation-validate:end
const GOAL_ROUTE = /^\/api\/threads\/[a-zA-Z0-9_-]{1,100}\/goal$/;
const CONTINUE_GOAL_ROUTE = /^\/api\/threads\/[a-zA-Z0-9_-]{1,100}\/goal\/continue$/;
const THREAD_PIN_ROUTE = /^\/api\/threads\/[a-zA-Z0-9_-]{1,100}\/pin$/;
const THREAD_QUEUE_ROUTE = /^\/api\/threads\/[a-zA-Z0-9_-]{1,100}\/queue$/;
const THREAD_QUEUE_ITEM_ROUTE = /^\/api\/threads\/[a-zA-Z0-9_-]{1,100}\/queue\/[A-Za-z0-9_-]{1,160}$/;
const THREAD_QUEUE_STEER_ROUTE = /^\/api\/threads\/[a-zA-Z0-9_-]{1,100}\/queue\/[A-Za-z0-9_-]{1,160}\/steer$/;
const IMAGE_ATTACHMENT_ID = /^[a-f\d-]{36}\.(?:png|jpg|jpeg|gif|webp)$/i;
const FILE_ATTACHMENT_ID = /^[a-f\d-]{36}$/i;
const nativeUploadKinds = {image: 5 * 1024 * 1024, file: 100 * 1024 * 1024};

function registerChatIpc({
  ipcMain, isChatSender, installKey, gatewayConfigOrThrow, gatewaySessionFor,
  gatewayRequest, readWorkspacePreview, openManagement, convertOfficePreview,
}) {
  function uploadDesktopAttachment({kind, name, mime, data} = {}) {
    const sizeLimit = Object.hasOwn(nativeUploadKinds, kind) && nativeUploadKinds[kind];
    if (!sizeLimit || typeof name !== 'string' || typeof mime !== 'string' || !ArrayBuffer.isView(data) || !data.byteLength || data.byteLength > sizeLimit) {
      throw Error('附件格式或大小无效');
    }
    const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const headers = {'X-Upload-Owner': `dsh-${installKey}`};
    if (kind === 'image') {
      if (!/^image\/(?:png|jpeg|gif|webp)$/.test(mime)) throw Error('请选择 PNG、JPEG、GIF 或 WebP 图片');
      return gatewayRequest('POST', '/api/uploads/images', {dataUrl: `data:${mime};base64,${bytes.toString('base64')}`, name: name.slice(0, 160)}, {headers});
    }
    return gatewayRequest('POST', '/api/uploads/files', bytes, {headers: {
      ...headers,
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent(name.slice(0, 160)),
      'X-File-Type': /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : 'application/octet-stream',
    }});
  }

  ipcMain.handle('preview:file-grant', async (event, {path: filePath} = {}) => {
    if (!isChatSender(event)) throw Error('预览入口不可用');
    return readWorkspacePreview(filePath);
  });
  // DSH officeKit/render backing conversion: the adapter has already
  // authorized the source path (session scope + preview:file-grant
  // project containment) and fetched its bytes through that grant; here
  // we only convert those bytes to PDF locally. No file path is accepted
  // on this channel, so it cannot widen the grant's reach.
  ipcMain.handle('preview:office-pdf', async (event, {data, name} = {}) => {
    if (!isChatSender(event)) throw Error('预览入口不可用');
    if (!convertOfficePreview) return {ok: false, code: 'unavailable', message: 'Office 预览不可用'};
    if (!ArrayBuffer.isView(data) || !data.byteLength || data.byteLength > 16 * 1024 * 1024
      || typeof name !== 'string' || !/\.(docx|pptx)$/i.test(name)) {
      return {ok: false, code: 'unsupported-format', message: '此 Office 文件不受支持。'};
    }
    try {
      const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      const pdf = await convertOfficePreview(bytes, name);
      return {ok: true, data: new Uint8Array(pdf)};
    } catch (error) {
      return {ok: false, code: error?.reason || 'failed', message: error?.message || 'Office 转换失败'};
    }
  });
  ipcMain.handle('chat:ticket', async (event) => {
    if (!isChatSender(event)) throw Error('聊天入口无权申请连接票据');
    const {config, port: gatewayPort} = gatewayConfigOrThrow();
    const issued = await gatewayRequest('POST', '/api/auth/ws-ticket', {});
    return {ticket: issued.ticket || '', port: gatewayPort, secure: Boolean(config.https && config.https.enabled), gatewaySession: gatewaySessionFor(config, gatewayPort)};
  });
  // @cmc/huddle stream: the gateway SSE stream is never-ending, so it
  // cannot ride chat:api. The main process owns the single upstream
  // connection (gateway token stays here) and forwards each snapshot to
  // the renderer; stream-stop / sender destruction tears it down.
  let huddleStreamSession = null;
  const stopHuddleStream = () => { huddleStreamSession?.stop(); huddleStreamSession = null; };
  const openGatewayHuddleStream = ({onChunk, onEnd}) => {
    let config, gatewayPort;
    try { ({config, port: gatewayPort} = gatewayConfigOrThrow()); } catch (error) { onEnd(error); return () => {}; }
    const secure = Boolean(config.https && config.https.enabled);
    const options = {host: '127.0.0.1', port: gatewayPort, path: '/api/console-management/huddle/stream', method: 'GET', timeout: 0,
      headers: {Accept: 'text/event-stream', ...(config.token ? {Authorization: `Bearer ${config.token}`} : {})}};
    if (secure) {
      try { options.ca = fs.readFileSync(config.https.certPath); } catch { onEnd(Error('网关证书无法读取')); return () => {}; }
    }
    const request = (secure ? https : http).request(options, (response) => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.resume();
        onEnd(Error(`HTTP ${response.statusCode}`));
        return;
      }
      response.setEncoding('utf8');
      response.on('data', onChunk);
      response.on('end', () => onEnd());
      response.on('error', onEnd);
    });
    request.on('error', onEnd);
    request.end();
    return () => request.destroy();
  };
  ipcMain.handle('huddle:stream-start', async (event) => {
    if (!isChatSender(event)) throw Error('协作台流不可用');
    stopHuddleStream();
    const sender = event.sender;
    const alive = () => Boolean(sender) && !sender.isDestroyed();
    const session = createHuddleStreamSession({
      open: openGatewayHuddleStream,
      onSnapshot: (raw) => { if (alive()) sender.send('huddle:stream-event', raw); },
      onEnd: (error) => {
        if (huddleStreamSession === session) huddleStreamSession = null;
        if (alive()) sender.send('huddle:stream-end', {message: error ? String(error.message || error) : ''});
      },
    });
    huddleStreamSession = session;
    sender.once('destroyed', () => { if (huddleStreamSession === session) stopHuddleStream(); });
    session.start();
    return {ok: true};
  });
  ipcMain.handle('huddle:stream-stop', async (event) => {
    if (isChatSender(event)) stopHuddleStream();
    return {ok: true};
  });
  ipcMain.handle('chat:api', async (event, {method, path: requestPath, body} = {}) => {
    const target = String(requestPath || '');
    if (!isChatSender(event) || target.includes('..')) {
      throw Error('不允许的网关请求');
    }
    if (method === 'GET' && (GOAL_ROUTE.test(target) || CHAT_API_ALLOWLIST.some((pattern) => pattern.test(target)))) {
      // Both the DSH context badge and the Huddle card consume totals only.
      return gatewayRequest(method, target.startsWith('/api/usage?') ? target + '&summary=1' : target);
    }
    if (method === 'GET' && /^\/api\/approvals\?threadId=[\w-]{1,200}$/.test(target)) {
      const threadId = target.split('=')[1];
      const {approvals} = await gatewayRequest('GET', target);
      return {approvals: approvals.filter(row => row.threadId === threadId && row.status === 'pending')};
    }
    const interaction = /^\/api\/approvals\/((?:[\w.-]|%3A|:){1,512})\/(resolve|answer)$/i.exec(target);
    if (method === 'POST' && interaction) {
      if (!body || typeof body !== 'object' || !/^[\w-]{1,200}$/.test(body.threadId) || Object.keys(body).length !== 2) throw Error('无效的会话请求');
      const id = decodeURIComponent(interaction[1]);
      const {approvals} = await gatewayRequest('GET', '/api/approvals?threadId=' + body.threadId);
      const pending = approvals.find(row => row.id === id && row.threadId === body.threadId && row.status === 'pending');
      if (!pending) throw Error('该请求已处理或已过期');
      if (interaction[2] === 'resolve') {
        if (pending.approvalType === 'question' || !['accept','decline'].includes(body.decision)) throw Error('无效的审批结果');
        return gatewayRequest(method, target, {decision:body.decision});
      }
      if (pending.approvalType !== 'question' || !body.answers || Array.isArray(body.answers) || typeof body.answers !== 'object'
        || !Object.keys(body.answers).length || JSON.stringify(body.answers).length > 262144
        || !Object.values(body.answers).every(v => Array.isArray(v?.answers) && v.answers.length === 1 && typeof v.answers[0] === 'string' && v.answers[0].trim() && v.answers[0].length <= 20000)) throw Error('请回答所有问题');
      return gatewayRequest(method, target, {threadId:body.threadId,answers:body.answers});
    }
    if (method === 'PATCH' && /^\/api\/threads\/[\w-]{1,200}$/.test(target)) {
      if (typeof body?.title !== 'string' || !body.title.trim() || body.title.length > 160 || Object.keys(body).length !== 1) throw Error('无效的会话标题');
      return gatewayRequest(method, target, {title:body.title.trim()});
    }
    if (method === 'POST' && /^\/api\/threads\/[\w-]{1,200}\/(?:archive|unarchive|unread|fork|read)$/.test(target)) {
      if (target.endsWith('/read')) {
        if (!Number.isSafeInteger(body?.completedAt) || body.completedAt < 1) throw Error('无效的已读位置');
        return gatewayRequest(method, target, {completedAt:body.completedAt});
      }
      if (body != null && Object.keys(body).length) throw Error('无效的会话操作参数');
      return gatewayRequest(method, target, {});
    }
    for (const handle of androidActions) {
      const handled = await handle(method, target, body, gatewayRequest);
      if (handled !== undefined) return handled;
    }
    if (method === 'GET' && validateAutomationTargetsPath(target)) return gatewayRequest(method, target);
    if (method === 'GET' && validateStatisticsPath(target)) return gatewayRequest(method, target);
    if (method === 'POST' && target.startsWith(STATISTICS_BASE)) {
      const route = target.slice(STATISTICS_BASE.length);
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : null;
      if (route === 'index' && keys?.length === 1 && ['refresh', 'pause'].includes(body.action)) return gatewayRequest(method, target, {action: body.action});
      if (route === 'quota/auto' && keys?.length === 1 && typeof body.enabled === 'boolean') return gatewayRequest(method, target, {enabled: body.enabled});
      if (route === 'quota/refresh' && keys?.length === 0) return gatewayRequest(method, target, {});
      if (route === 'quotas/refresh' && keys?.length === 1 && ['agy', 'claude', 'zcode', 'ecnu', 'opencode'].includes(body.source)) return gatewayRequest(method, target, {source: body.source});
      if (route === 'request-retention' && keys?.length === 1 && keys[0] === 'days' && Number.isInteger(body.days) && body.days >= 1 && body.days <= 3650) return gatewayRequest(method, target, {days: body.days});
      if (route === 'subagent-retention' && keys?.length === 1 && keys[0] === 'days' && Number.isInteger(body.days) && body.days >= 1 && body.days <= 3650) return gatewayRequest(method, target, {days: body.days});
      throw Error('统计操作或参数无效');
    }
    if ((method === 'PATCH' && GOAL_ROUTE.test(target)) || (method === 'POST' && CONTINUE_GOAL_ROUTE.test(target))) {
      if (!body || typeof body !== 'object' || JSON.stringify(body).length > 256 * 1024) throw Error('目标请求格式或大小无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && THREAD_PIN_ROUTE.test(target)) {
      if (!body || typeof body !== 'object' || typeof body.pinned !== 'boolean' || Object.keys(body).length !== 1) throw Error('置顶请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && WORKFLOW_RUN_ACTION_ROUTE.test(target)) {
      const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = target.endsWith('/stop')
        ? keys.length === 1 && validId(body.runId)
        : target.endsWith('/retry')
          ? keys.length === 2 && validId(body.runId) && validId(body.nodeId)
          : target.endsWith('/continue')
            ? keys.length === 3 && keys.includes('runId') && keys.includes('nodeId') && keys.includes('requestId')
              && validId(body.runId) && validId(body.nodeId)
              && typeof body.requestId === 'string' && /^[\w-]{8,160}$/.test(body.requestId)
            : validId(body?.runId) && validId(body?.approvalId) && (
              (keys.length === 3 && keys.includes('decision') && ['accept', 'decline'].includes(body.decision))
              || (keys.length === 3 && keys.includes('answers') && body.answers && typeof body.answers === 'object' && !Array.isArray(body.answers) && Object.values(body.answers).every((value) => typeof value === 'string')));
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('工作流操作请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && WORKFLOW_START_ROUTE.test(target)) {
      const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length === 3 && keys.includes('workflowId') && keys.includes('requestId') && keys.includes('expectedProjectPath')
        && validId(body.workflowId)
        && typeof body.requestId === 'string' && /^[\w-]{8,160}$/.test(body.requestId)
        && typeof body.expectedProjectPath === 'string' && body.expectedProjectPath.length <= 4096
        && !/[\u0000-\u001f\u007f]/.test(body.expectedProjectPath);
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('工作流启动请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && DAG_START_ROUTE.test(target)) {
      if (!validateDagStartBody(body) || JSON.stringify(body).length > 256 * 1024) throw Error('编排启动请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && DAG_STOP_ROUTE.test(target)) {
      if (!validateDagStopBody(body) || JSON.stringify(body).length > 256 * 1024) throw Error('编排停止请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && HUDDLE_GROUPS_ROUTE.test(target)) {
      const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,200}$/.test(value);
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length >= 1 && keys.length <= 2 && keys.includes('title')
        && keys.every((key) => key === 'title' || key === 'memberAgentIds')
        && typeof body.title === 'string' && body.title.trim().length >= 1 && body.title.length <= 120 && !/[\u0000-\u001f\u007f]/.test(body.title)
        && (body.memberAgentIds === undefined || (Array.isArray(body.memberAgentIds) && body.memberAgentIds.length <= 16 && body.memberAgentIds.every(validId)));
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('协作台建房请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'PATCH' && HUDDLE_MEMBERS_ROUTE.test(target)) {
      const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,200}$/.test(value);
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length >= 1 && keys.length <= 2
        && keys.every((key) => key === 'add' || key === 'remove')
        && (body.add === undefined || (Array.isArray(body.add) && body.add.length <= 16 && body.add.every(validId)))
        && (body.remove === undefined || (Array.isArray(body.remove) && body.remove.length <= 16 && body.remove.every(validId)));
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('协作台成员请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'DELETE' && HUDDLE_GROUP_ROUTE.test(target)) {
      const empty = body === undefined || body === null || (typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0);
      if (!empty) throw Error('协作台解散请求格式无效');
      return gatewayRequest(method, target);
    }
    if (method === 'POST' && HUDDLE_MESSAGE_ROUTE.test(target)) {
      const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,200}$/.test(value);
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const allowedKeys = new Set(['toAgentId', 'mentions', 'text', 'requestId', 'replyTo', 'rootAskId', 'parentAskId']);
      const mentionsOk = body?.mentions === undefined || (Array.isArray(body.mentions) && body.mentions.length <= 16 && body.mentions.every(validId));
      const shapeOk = keys.length >= 2 && keys.every((k) => allowedKeys.has(k))
        && (body.toAgentId === undefined || validId(body.toAgentId))
        && mentionsOk
        && (body.replyTo === undefined || validId(body.replyTo))
        && (body.rootAskId === undefined || validId(body.rootAskId))
        && (body.parentAskId === undefined || validId(body.parentAskId))
        && typeof body.text === 'string' && body.text.trim().length >= 1 && body.text.length <= 8000
        && typeof body.requestId === 'string' && /^[\w-]{8,160}$/.test(body.requestId);
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('协作台消息请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && HUDDLE_TASKS_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length === 1 && keys[0] === 'tasks' && Array.isArray(body.tasks)
        && body.tasks.length >= 1 && body.tasks.length <= 64
        && body.tasks.every((t) => t && typeof t === 'object' && !Array.isArray(t)
          && Object.keys(t).every((k) => k === 'taskId' || k === 'title' || k === 'files')
          && (t.taskId === undefined || (typeof t.taskId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(t.taskId)))
          && typeof t.title === 'string' && t.title.trim().length >= 1 && t.title.length <= 200
          && (t.files === undefined || (Array.isArray(t.files) && t.files.length <= 64 && t.files.every((f) => typeof f === 'string' && f.length <= 512))));
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('看板任务请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && HUDDLE_TASK_CLAIM_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.includes('assigneeAgentId')
        && keys.every((k) => ['assigneeAgentId', 'expectedRevision', 'files'].includes(k))
        && typeof body.assigneeAgentId === 'string' && /^[A-Za-z0-9:_-]{1,200}$/.test(body.assigneeAgentId)
        && (body.expectedRevision === undefined || (Number.isInteger(body.expectedRevision) && body.expectedRevision >= 1))
        && (body.files === undefined || (Array.isArray(body.files) && body.files.length <= 64 && body.files.every((f) => typeof f === 'string' && f.length <= 512)));
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('认领任务请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && HUDDLE_TASK_COMPLETE_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.every((k) => ['expectedRevision', 'files', 'status'].includes(k))
        && (body.expectedRevision === undefined || (Number.isInteger(body.expectedRevision) && body.expectedRevision >= 1))
        && (body.status === undefined || ['done', 'closed', 'open'].includes(body.status))
        && (body.files === undefined || (Array.isArray(body.files) && body.files.length <= 64 && body.files.every((f) => typeof f === 'string' && f.length <= 512)));
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('结项任务请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && HUDDLE_BLIND_ROUNDS_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.includes('prompt')
        && keys.every((k) => k === 'prompt' || k === 'participantIds')
        && typeof body.prompt === 'string' && body.prompt.trim().length >= 1 && body.prompt.length <= 8000
        && (body.participantIds === undefined || (Array.isArray(body.participantIds) && body.participantIds.length <= 16 && body.participantIds.every((id) => typeof id === 'string' && /^[A-Za-z0-9:_-]{1,200}$/.test(id))));
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('盲答轮次请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'PATCH' && HUDDLE_SEAT_POLICY_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length === 1 && keys[0] === 'tier' && ['ask', 'plan', 'readonly', 'auto_edit', 'full'].includes(body.tier);
      if (!shapeOk) throw Error('席位权限请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && HUDDLE_PROPOSAL_DECIDE_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length === 1 && keys[0] === 'decision' && ['approved', 'rejected'].includes(body.decision);
      if (!shapeOk) throw Error('建房提案审批请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'DELETE' && HUDDLE_APPROVAL_RULE_ROUTE.test(target)) {
      const empty = body === undefined || body === null || (typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0);
      if (!empty) throw Error('撤销审批规则请求格式无效');
      return gatewayRequest(method, target);
    }
    if (method === 'POST' && HUDDLE_DIRECT_MESSAGE_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length === 3 && keys.includes('toAgentId') && keys.includes('text') && keys.includes('requestId')
        && typeof body.toAgentId === 'string' && body.toAgentId.trim().length >= 1 && body.toAgentId.length <= 200
        && !/[\u0000-\u001f\u007f]/.test(body.toAgentId)
        && typeof body.text === 'string' && body.text.trim().length >= 1 && body.text.length <= 8000
        && typeof body.requestId === 'string' && /^[\w-]{8,160}$/.test(body.requestId);
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('协作台直聊消息请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && HUDDLE_ROLE_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length === 1 && keys[0] === 'role'
        && typeof body.role === 'string' && body.role.trim().length >= 1 && body.role.length <= 80 && !/[\u0000-\u001f\u007f]/.test(body.role);
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('协作台角色请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && HUDDLE_AGENT_ACTION_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length >= 1 && keys.length <= 2
        && keys.every((key) => key === 'action' || key === 'text')
        && ['steer', 'pause', 'resume', 'retry', 'cancel'].includes(body.action)
        && (body.text === undefined || (typeof body.text === 'string' && body.text.trim().length >= 1 && body.text.length <= 8000))
        && (body.action !== 'steer' || (typeof body.text === 'string' && body.text.trim().length >= 1));
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('协作台介入请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && target === '/api/mobile-management/huddle/settings') {
      const ranges = { tellWakeThreshold: [1,16], mergeDelayMs: [100,5000], askReminderSeconds: [10,3600], askTtlHours: [1,168] };
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      if (!keys.length || !keys.every(key => key === 'autoRead' ? typeof body[key] === 'boolean' :
        Object.hasOwn(ranges,key) && Number.isInteger(body[key]) && body[key] >= ranges[key][0] && body[key] <= ranges[key][1]))
        throw Error('Huddle 设置无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && CROSS_HARNESS_CONCURRENCY_POLICY_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const positive = (value) => Number.isInteger(value) && value >= 1 && value <= 100000;
      const shapeOk = keys.length >= 1 && keys.length <= 3
        && keys.every((key) => ['globalMax', 'perParentMax', 'defaultPerHarness'].includes(key))
        && (body.globalMax === undefined || positive(body.globalMax))
        && (body.perParentMax === undefined || positive(body.perParentMax))
        && (body.defaultPerHarness === undefined || positive(body.defaultPerHarness));
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('并发设置请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && HUDDLE_RESPOND_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const decisionKeysOk = keys.includes('decision')
        && keys.every((k) => ['decision', 'scope', 'isDangerous', 'isOutOfBounds', 'pattern'].includes(k))
        && ['accept', 'decline'].includes(body.decision)
        && (body.scope === undefined || ['once', 'turn', 'group'].includes(body.scope))
        && (body.isDangerous === undefined || typeof body.isDangerous === 'boolean')
        && (body.isOutOfBounds === undefined || typeof body.isOutOfBounds === 'boolean')
        && (body.pattern === undefined || (typeof body.pattern === 'string' && body.pattern.length <= 200));
      const shapeOk = decisionKeysOk
        || (keys.length === 1 && keys[0] === 'answers' && body.answers && typeof body.answers === 'object' && !Array.isArray(body.answers)
          && Object.keys(body.answers).length >= 1 && Object.keys(body.answers).length <= 32
          && Object.entries(body.answers).every(([key, value]) => key.length >= 1 && key.length <= 200
            && value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1
            && Array.isArray(value.answers) && value.answers.length === 1
            && typeof value.answers[0] === 'string' && value.answers[0].trim().length >= 1 && value.answers[0].length <= 20000));
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('协作台审批请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && CROSS_HARNESS_TASK_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length >= 2 && keys.length <= 4
        && keys.every((key) => ['parentId', 'model', 'text', 'clientRequestId'].includes(key))
        && typeof body.parentId === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(body.parentId)
        && typeof body.text === 'string' && body.text.trim().length >= 1 && body.text.length <= 200000 && !/^\/goal\s/i.test(body.text)
        && (body.model === undefined || (typeof body.model === 'string' && body.model.length >= 1 && body.model.length <= 512 && !/[\u0000-\u001f\u007f]/.test(body.model)))
        && (body.clientRequestId === undefined || (typeof body.clientRequestId === 'string' && /^[\w-]{8,160}$/.test(body.clientRequestId)));
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('委派请求格式无效');
      return gatewayRequest(method, '/api/subagents/tasks', body);
    }
    if (method === 'POST' && CROSS_HANDOFF_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length >= 3 && keys.length <= 7
        && keys.every((key) => ['sourceThreadId', 'targetModel', 'requestId', 'continuationText', 'effort', 'budgetBytes', 'previewHash'].includes(key))
        && typeof body.sourceThreadId === 'string' && /^[A-Za-z0-9:_-]{1,256}$/.test(body.sourceThreadId)
        && typeof body.targetModel === 'string' && /^[\x21-\x7E]{1,400}$/.test(body.targetModel)
        && typeof body.requestId === 'string' && /^[\w-]{1,160}$/.test(body.requestId)
        && (body.continuationText === undefined || (typeof body.continuationText === 'string' && body.continuationText.length <= 20000))
        && (body.effort === undefined || (typeof body.effort === 'string' && body.effort.trim().length >= 1 && body.effort.length <= 40 && !/[\u0000-\u001f\u007f]/.test(body.effort)))
        && (body.budgetBytes === undefined || (Number.isInteger(body.budgetBytes) && body.budgetBytes >= 4096 && body.budgetBytes <= 64000))
        && (body.previewHash === undefined || (typeof body.previewHash === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(body.previewHash)));
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('跨 Harness 接续请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && TERMINAL_SESSION_CREATE_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length <= 2 && keys.every((key) => ['cols', 'rows'].includes(key))
        && (body.cols === undefined || (Number.isInteger(body.cols) && body.cols >= 20 && body.cols <= 240))
        && (body.rows === undefined || (Number.isInteger(body.rows) && body.rows >= 5 && body.rows <= 80));
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('终端请求格式无效');
      return gatewayRequest(method, target, body ?? {});
    }
    if (method === 'POST' && TERMINAL_SESSION_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = target.endsWith('/input')
        ? keys.length >= 1 && keys.length <= 2 && keys.every((key) => ['text', 'appendNewline'].includes(key))
          && typeof body.text === 'string' && body.text.length >= 1 && body.text.length <= 20000
          && (body.appendNewline === undefined || typeof body.appendNewline === 'boolean')
        : target.endsWith('/resize')
          ? keys.length === 2 && keys.every((key) => ['cols', 'rows'].includes(key))
            && Number.isInteger(body.cols) && body.cols >= 20 && body.cols <= 240
            && Number.isInteger(body.rows) && body.rows >= 5 && body.rows <= 80
          : keys.length === 0;
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('终端请求格式无效');
      return gatewayRequest(method, target, body ?? {});
    }
    if (method === 'POST' && CROSS_HANDOFF_PREVIEW_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length >= 2 && keys.length <= 3
        && keys.every((key) => ['sourceThreadId', 'targetModel', 'budgetBytes'].includes(key))
        && typeof body.sourceThreadId === 'string' && /^[A-Za-z0-9:_-]{1,256}$/.test(body.sourceThreadId)
        && typeof body.targetModel === 'string' && /^[\x21-\x7E]{1,400}$/.test(body.targetModel)
        && (body.budgetBytes === undefined || (Number.isInteger(body.budgetBytes) && body.budgetBytes >= 4096 && body.budgetBytes <= 64000));
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('接续预览请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && QUOTA_REFRESH_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length <= 1 && keys.every((key) => key === 'source')
        && (body.source === undefined || (typeof body.source === 'string' && /^[a-z0-9_-]{1,64}$/i.test(body.source)));
      if (!shapeOk) throw Error('额度刷新请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && MODEL_ACCOUNT_ACTION_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const strOk = (value, max) => typeof value === 'string' && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
      const isModels = target.endsWith('/models');
      const shapeOk = keys.length >= 3 && keys.length <= 6
        && keys.every((key) => ['app', 'baseUrl', 'model', 'apiKey', 'provider', 'apiMode'].includes(key))
        && ['deepseek', 'hermes'].includes(body.app)
        && strOk(body.baseUrl, 512) && body.baseUrl.trim().length >= 1
        && (isModels || (strOk(body.model, 256) && body.model.trim().length >= 1))
        && (body.model === undefined || strOk(body.model, 256))
        && (body.apiKey === undefined || strOk(body.apiKey, 8192))
        && (body.provider === undefined || (strOk(body.provider, 128) && body.provider.trim().length >= 1))
        && (body.apiMode === undefined || strOk(body.apiMode, 64));
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('模型账户请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && MODEL_OAUTH_ACTION_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : null;
      if (!keys || keys.length !== 0) throw Error('授权请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && ASSISTANT_COORDINATE_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length === 3 && keys.includes('coordinate') && keys.includes('text') && keys.includes('requestId')
        && body.coordinate === true
        && typeof body.text === 'string' && body.text.trim().length >= 1 && body.text.length <= 32000
        && typeof body.requestId === 'string' && /^[\w-]{8,100}$/.test(body.requestId);
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('统筹请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && ASSISTANT_TASK_ACTION_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      let shapeOk = false;
      if (target.endsWith('/continue')) {
        shapeOk = keys.length === 2 && keys.includes('text') && keys.includes('requestId')
          && typeof body.text === 'string' && body.text.trim().length >= 1 && body.text.length <= 32000
          && typeof body.requestId === 'string' && /^[\w-]{8,100}$/.test(body.requestId);
      } else if (target.endsWith('/stop')) {
        shapeOk = keys.length === 0;
      } else if (target.endsWith('/approve')) {
        shapeOk = keys.length >= 2 && keys.length <= 3 && keys.includes('approvalId')
          && keys.every((key) => ['approvalId', 'decision', 'answers'].includes(key))
          && typeof body.approvalId === 'string' && body.approvalId.length >= 1 && body.approvalId.length <= 200
          && ((body.decision !== undefined && body.answers === undefined && ['accept', 'decline'].includes(body.decision))
            || (body.answers !== undefined && body.decision === undefined && body.answers && typeof body.answers === 'object' && !Array.isArray(body.answers)));
      }
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('统筹任务请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && DSH_PLUGIN_CALL_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length <= 1 && keys.every((key) => key === 'args')
        && (body.args === undefined || (body.args && typeof body.args === 'object' && !Array.isArray(body.args)));
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('插件工具请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'POST' && THREAD_QUEUE_ROUTE.test(target)) {
      const hasAttachments = body && typeof body === 'object' && ((Array.isArray(body.images) && body.images.length > 0) || (Array.isArray(body.files) && body.files.length > 0));
      if (!body || typeof body !== 'object' || typeof body.id !== 'string' || !body.id || typeof body.text !== 'string' || (!body.text.trim() && !hasAttachments) || JSON.stringify(body).length > 256 * 1024) throw Error('排队请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'PATCH' && THREAD_QUEUE_ITEM_ROUTE.test(target)) {
      const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const shapeOk = keys.length === 1 && keys[0] === 'text' && typeof body.text === 'string' && body.text.trim().length >= 1 && body.text.length <= 200000;
      if (!shapeOk || JSON.stringify(body).length > 256 * 1024) throw Error('队列编辑请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'DELETE' && THREAD_QUEUE_ITEM_ROUTE.test(target)) {
      const empty = body === undefined || body === null || (typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0);
      if (!empty) throw Error('队列移除请求格式无效');
      return gatewayRequest(method, target);
    }
    if (method === 'POST' && THREAD_QUEUE_STEER_ROUTE.test(target)) {
      const empty = body === undefined || body === null || (typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0);
      if (!empty) throw Error('队列引导请求格式无效');
      return gatewayRequest(method, target, {});
    }
    if ((method === 'POST' && AUTOMATION_CREATE_ROUTE.test(target)) || (method === 'PATCH' && AUTOMATION_ITEM_ROUTE.test(target))) {
      if (!validateAutomationEditBody(body) || JSON.stringify(body).length > 256 * 1024) throw Error('定时任务请求格式无效');
      return gatewayRequest(method, target, body);
    }
    if (method === 'DELETE' && AUTOMATION_ITEM_ROUTE.test(target)) {
      const empty = body === undefined || body === null || (typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0);
      if (!empty) throw Error('定时任务删除请求格式无效');
      return gatewayRequest(method, target);
    }
    if (method === 'POST' && AUTOMATION_RUN_ROUTE.test(target)) {
      if (!validateAutomationRunBody(body) || JSON.stringify(body).length > 256 * 1024) throw Error('定时任务执行请求格式无效');
      return gatewayRequest(method, target, body);
    }
    throw Error('不允许的网关请求');
  });
  ipcMain.handle('chat:upload', (event, upload) => {
    if (!isChatSender(event)) throw Error('不允许的附件上传');
    return uploadDesktopAttachment(upload);
  });
  ipcMain.handle('chat:attachment', (event, {kind, id} = {}) => {
    const valid = typeof id === 'string' && (kind === 'image' ? IMAGE_ATTACHMENT_ID.test(id) : kind === 'file' && FILE_ATTACHMENT_ID.test(id));
    if (!isChatSender(event) || !valid) throw Error('不允许的附件读取');
    return gatewayRequest('GET', `/api/uploads/${kind === 'image' ? 'images' : 'files'}/${id}`, undefined, {attachment: true});
  });
  ipcMain.handle('management:open', async (event, {kind} = {}) => {
    if (!isChatSender(event)) throw Error('管理入口不可用');
    return openManagement(kind);
  });
}

module.exports = {registerChatIpc};
