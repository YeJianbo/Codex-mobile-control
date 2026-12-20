// Subagent receipts and actions: `cross_harness_start` registration
// receipts, native collab actions (spawn/send/wait/close/resume/...), and
// gateway `cross_harness_*` calls. Only verified receipt fields are read;
// no receipt means no invented identity. Pure parsing/labels — the bundle
// wrappers supply the result text and the details-card render helpers.
import { isZhLocale } from './format.mjs'
import { toolTail } from './tool-names.mjs'

/** Trimmed non-empty string, or void 0. */
export function textOf(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : void 0
}
export const subagentTextOf = textOf

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const STATE_LABELS = {
  starting: ['启动中', 'Starting'],
  running: ['运行中', 'Running'],
  waiting_approval: ['等待审批', 'Waiting for approval'],
  completed: ['已完成', 'Completed'],
  failed: ['失败', 'Failed'],
  error: ['失败', 'Failed'],
  interrupted: ['已停止', 'Stopped'],
  cancelled: ['已停止', 'Stopped'],
  canceled: ['已停止', 'Stopped'],
  stopped: ['已停止', 'Stopped'],
  queued: ['等待中', 'Queued'],
  pending: ['等待中', 'Pending'],
}

/** Known states localize; unknown states pass through verbatim. */
export function stateLabel(state, zh) {
  if (typeof state !== 'string' || state === '') return void 0
  const known = STATE_LABELS[state]
  return known ? known[zh ? 0 : 1] : state
}

/** Cross-harness receipts: only a missing state is void; anything else unknown passes through. */
export function crossHarnessStateLabel(state, zh) {
  if (state === void 0) return void 0
  const known = STATE_LABELS[state]
  return known ? known[zh ? 0 : 1] : state
}

/** Subagent actions additionally fold the backend collab status `errored`. */
export function subagentStateLabelOf(state, zh) {
  if (state === 'errored') return zh ? '失败' : 'Failed'
  return stateLabel(state, zh)
}

// --- cross_harness_start receipts -------------------------------------------

/**
 * Parse a registration receipt. Requires a taskId and a model; only the
 * verified fields (taskId, childId, model/actualModel, effort, state,
 * readOnly) are kept.
 */
export function crossHarnessReceiptOf(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  const value = parseJson(text)
  if (!isRecord(value)) return null
  const field = (key) => textOf(value[key])
  const taskId = field('taskId')
  const model = field('model')
  const actualModel = field('actualModel')
  if (taskId === void 0 || (model === void 0 && actualModel === void 0)) return null
  return {
    taskId,
    childId: field('childId'),
    model,
    actualModel,
    effort: field('effort'),
    state: field('state'),
    readOnly: value.readOnly === true,
  }
}

export function crossHarnessModelLabel(receipt) {
  const raw = receipt.actualModel ?? receipt.model ?? ''
  const separator = raw.indexOf('::')
  return separator > 0 ? raw.slice(separator + 2) : raw
}

export function crossHarnessStartSummary(receipt, zh) {
  const parts = [zh ? '已创建子代理' : 'Subagent created', crossHarnessModelLabel(receipt)]
  if (receipt.effort !== void 0) parts.push(receipt.effort)
  const label = crossHarnessStateLabel(receipt.state, zh)
  if (label !== void 0) parts.push(label)
  return parts.filter((part) => part !== '').join(' · ')
}

/**
 * Details-card model for a start receipt, with the live child state folded
 * over the frozen registration state when supplied. Returns the plain
 * fields; the bundle renders them through its detailList/detailBadge.
 */
export function crossHarnessStartDetailsModel(text, t, locale, liveState) {
  const receipt = crossHarnessReceiptOf(text)
  if (receipt === null) return null
  if (typeof liveState === 'string' && liveState !== '') receipt.state = liveState
  const zh = isZhLocale(locale)
  const summary = crossHarnessStartSummary(receipt, zh)
  const fields = [{ label: t('detail.field.model'), value: receipt.actualModel ?? receipt.model }]
  if (receipt.effort !== void 0) fields.push({ label: zh ? '思考强度' : 'Effort', value: receipt.effort })
  if (receipt.state !== void 0) fields.push({ label: t('detail.state'), value: receipt.state })
  fields.push({ label: t('detail.field.job'), value: receipt.taskId })
  if (receipt.childId !== void 0) fields.push({ label: zh ? '子会话 ID' : 'Child session ID', value: receipt.childId })
  const badgeStatus = receipt.state === 'starting' ? 'provisioning' : receipt.state === 'waiting_approval' ? 'pending' : receipt.state
  return { summary, fields, badgeStatus }
}

/** Folded summary from result text alone (the wrapper handles running/error blocks). */
export function crossHarnessStartBlockSummary(resultText, locale, liveState) {
  const receipt = crossHarnessReceiptOf(resultText)
  if (receipt === null) return void 0
  if (typeof liveState === 'string' && liveState !== '') receipt.state = liveState
  return crossHarnessStartSummary(receipt, isZhLocale(locale))
}

export function crossHarnessStartDetails(text, t, locale, liveState, detailList, detailBadge) {
  const model = crossHarnessStartDetailsModel(text, t, locale, liveState)
  if (model === null) return null
  return detailList(
    [{ title: model.summary, ...(model.badgeStatus === void 0 ? {} : { badge: detailBadge(model.badgeStatus, t) }), fields: model.fields }],
    model.summary,
    t,
  )
}

export function crossHarnessStartBlockStatusSummary(block, resultText, locale, liveState) {
  const zh = isZhLocale(locale)
  if (!('kind' in block)) return zh ? '正在创建子代理' : 'Creating subagent'
  if (block.isError) return zh ? '创建子代理失败' : 'Subagent creation failed'
  return crossHarnessStartBlockSummary(resultText, locale, liveState)
}

// --- subagent actions ---------------------------------------------------------

const ACTION_KINDS = {
  spawn_agent: 'spawn',
  send_input: 'send',
  send_message: 'send',
  wait_agent: 'wait',
  wait: 'wait',
  cross_harness_wait: 'wait',
  close_agent: 'close',
  resume_agent: 'resume',
  cross_harness_start: 'start',
  cross_harness_status: 'status',
  cross_harness_followup: 'followup',
  cross_harness_stop: 'stop',
  cross_harness_peer_send: 'peer',
  peer_send: 'peer',
  send_peer_message: 'peer',
  followup_task: 'followup',
  interrupt_agent: 'interrupt',
  subagent_activity: 'activity',
}

export function subagentActionKind(toolName) {
  return ACTION_KINDS[toolTail(toolName)] ?? void 0
}

/**
 * Receipts arrive bare, under `structuredContent`, or inside MCP content
 * parts. A shape counts when it carries a taskId, a task name/childId, or
 * a collab action detail (status / per-agent states / receivers).
 */
export function subagentReceiptOf(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  const value = parseJson(text)
  const pick = (candidate) => {
    if (!isRecord(candidate)) return null
    if (typeof candidate.taskId === 'string' && candidate.taskId) return candidate
    if (typeof candidate.task_name === 'string' || typeof candidate.taskName === 'string' || (typeof candidate.childId === 'string' && candidate.childId)) return candidate
    if (typeof candidate.action === 'string' && (candidate.status || candidate.agentsStates || candidate.receiverThreadIds)) return candidate
    return null
  }
  const direct = pick(value) || pick(value?.structuredContent)
  if (direct !== null) return direct
  if (Array.isArray(value?.content)) {
    for (const part of value.content) {
      if (!isRecord(part) || typeof part.text !== 'string') continue
      const inner = parseJson(part.text)
      const found = pick(inner) || pick(inner?.structuredContent)
      if (found !== null) return found
    }
  }
  return null
}

function labelFromPath(value) {
  const path = textOf(value)
  return path ? path.split('/').filter(Boolean).at(-1) : void 0
}

/** Display name for an agent: explicit labels first, then ids, then receiver lists. */
export function subagentLabelOf(args, receipt) {
  const names = [
    textOf(args?.agentLabel), textOf(args?.label), textOf(args?.nickname), textOf(args?.agent_name),
    textOf(args?.agentName), labelFromPath(args?.task_name), labelFromPath(args?.taskName), textOf(args?.name),
    textOf(receipt?.nickname), textOf(receipt?.agent_name), labelFromPath(receipt?.task_name),
    labelFromPath(receipt?.taskName), textOf(receipt?.name), labelFromPath(args?.agentPath), labelFromPath(receipt?.agentPath),
  ]
  for (const name of names) {
    if (name) return name.length > 48 ? name.slice(0, 48) + '…' : name
  }
  const ids = [
    textOf(args?.childId), textOf(receipt?.childId), textOf(args?.targetChildId), textOf(args?.receiverId),
    textOf(args?.agentId), textOf(args?.taskId), textOf(receipt?.taskId),
  ]
  for (const id of ids) {
    if (id) return id
  }
  const targets = Array.isArray(args?.receiverThreadIds)
    ? args.receiverThreadIds
    : Array.isArray(args?.targetThreadIds)
      ? args.targetThreadIds
      : Array.isArray(args?.agentIds)
        ? args.agentIds
        : void 0
  if (targets?.length) {
    const first = textOf(targets[0])
    return first ? first + (targets.length > 1 ? ` +${targets.length - 1}` : '') : void 0
  }
  return void 0
}

function parseArgsObject(argsRaw) {
  let args = parseJson(argsRaw || '')
  if (!isRecord(args)) args = {}
  return args
}

function agentsStateOf(receipt) {
  if (!receipt?.agentsStates || typeof receipt.agentsStates !== 'object') return void 0
  const states = Object.values(receipt.agentsStates)
  if (!states.length) return void 0
  if (states.some((entry) => entry?.status === 'errored' || entry?.status === 'error')) return 'error'
  if (states.some((entry) => entry?.status === 'running' || entry?.status === 'pending')) return 'running'
  return states.every((entry) => entry?.status === 'completed') ? 'completed' : void 0
}

/**
 * Folded summary for a subagent action row: verb + agent + real state.
 * `resultText` is the block's single result text (undefined when the call
 * has not settled); `done` mirrors `"kind" in block`.
 */
export function subagentActionSummary({ toolName, argsRaw, done, resultText, zh }) {
  const action = subagentActionKind(toolName)
  if (action === void 0) return void 0
  const args = parseArgsObject(argsRaw)
  const receipt = done ? subagentReceiptOf(resultText) : null
  const label = subagentLabelOf(args, receipt)
  const activityState = action === 'activity' && receipt?.kind === 'completed'
    ? (zh ? '已完成' : 'Completed')
    : action === 'activity' && receipt?.kind === 'started'
      ? (zh ? '已启动' : 'Started')
      : void 0
  const stateText = subagentStateLabelOf(receipt?.state, zh)
    ?? subagentStateLabelOf(agentsStateOf(receipt), zh)
    ?? activityState
    ?? (done ? void 0 : zh ? '运行中' : 'Running')
  const modelRaw = textOf(receipt?.actualModel) ?? textOf(receipt?.model) ?? textOf(args?.model)
  const model = modelRaw ? modelRaw.split('::').at(-1) : void 0
  const effort = textOf(receipt?.effort) ?? textOf(args?.effort) ?? textOf(args?.reasoning_effort) ?? textOf(args?.reasoningEffort)
  const labelIsId = label !== void 0
    && (label === textOf(args?.childId) || label === textOf(receipt?.childId) || label === textOf(args?.taskId) || label === textOf(receipt?.taskId))
  const parts = []
  if (action === 'spawn' || action === 'start') parts.push(zh ? '已创建' : 'Created')
  else if (action === 'status') parts.push(zh ? '查询' : 'Checked')
  else if (action === 'wait') parts.push(zh ? '等待' : 'Waiting')
  else if (action === 'send' || action === 'peer') parts.push(zh ? '发送给' : 'Sent to')
  else if (action === 'followup') parts.push(zh ? '跟进' : 'Follow-up')
  else if (action === 'stop') parts.push(zh ? '已停止' : 'Stopped')
  else if (action === 'interrupt') parts.push(zh ? '中断' : 'Interrupted')
  else if (action === 'close') parts.push(zh ? '关闭' : 'Closed')
  else if (action === 'resume') parts.push(zh ? '恢复' : 'Resumed')
  if (label && !(labelIsId && model && (action === 'spawn' || action === 'start'))) parts.push(label)
  if (model && (action === 'spawn' || action === 'start')) parts.push(model)
  if (effort && (action === 'spawn' || action === 'start')) parts.push(effort)
  if (stateText && stateText !== parts.at(-1)) parts.push(stateText)
  return parts.length ? parts.join(' · ') : void 0
}

/**
 * Openable child-session links for the expanded body, de-duplicated and
 * shape-checked; a single link carries the shared agent label.
 */
export function subagentChildLinks({ toolName, argsRaw, outputText }) {
  if (subagentActionKind(toolName) === void 0) return []
  const args = parseArgsObject(argsRaw)
  const receipt = subagentReceiptOf(outputText)
  const parentSessionId = textOf(args.parentSessionId) ?? textOf(receipt?.parentSessionId)
  const mode = args.mode === 'one-shot' || args.mode === 'continuable' ? args.mode : receipt?.readOnly === true ? 'one-shot' : 'continuable'
  const links = []
  const seen = new Set()
  const sharedLabel = subagentLabelOf(args, receipt)
  const add = (id, label) => {
    const childId = textOf(id)
    if (!childId || seen.has(childId) || !/^[A-Za-z0-9_-]{1,100}$/.test(childId)) return
    seen.add(childId)
    links.push({ childId, label: textOf(label) || childId, ...(parentSessionId ? { parentSessionId } : {}), mode })
  }
  const collect = (value) => {
    if (!Array.isArray(value)) return
    for (const item of value) {
      if (item && typeof item === 'object') add(item.childId || item.threadId || item.id, item.nickname || item.name || item.task_name || item.taskName)
      else add(item)
    }
  }
  collect(args.receiverThreadIds)
  collect(args.targetThreadIds)
  collect(args.agentIds)
  collect(receipt?.receiverThreadIds)
  collect(receipt?.targetThreadIds)
  if (receipt?.agentsStates && typeof receipt.agentsStates === 'object') {
    for (const id of Object.keys(receipt.agentsStates)) add(id)
  }
  add(args.childId, args.agentLabel)
  add(receipt?.childId, args.agentLabel)
  add(args.targetChildId)
  add(args.receiverId)
  add(args.agentId)
  add(args.threadId)
  add(args.agentThreadId, args.agentLabel)
  add(receipt?.agentThreadId, args.agentLabel)
  if (links.length === 1 && sharedLabel && links[0].label === links[0].childId) links[0].label = sharedLabel
  return links
}
