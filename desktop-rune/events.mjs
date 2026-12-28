import { historyMessageId, persistedMessageId, runeAssistantId, runeInboxId, sessionId, taskLink } from './scope.mjs'
import { parentQuestionNotice, questionReplyKey, questionReplyText } from './questions.mjs'

const TEXT_PHASES = new Set(['commentary', 'final_answer'])
const SUCCESS_STATUSES = new Set(['completed', 'ok', 'success'])
const DIFF_HUNK = /^@@/
const DIFF_GIT = /^diff --git /
const DIFF_ADD = /^\*\*\* Add File: (.+)$/
const DIFF_UPDATE = /^\*\*\* Update File: (.+)$/
const DIFF_DELETE = /^\*\*\* Delete File: (.+)$/

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonNegativeInt(value) {
  const number = finiteNumber(value)
  return number !== undefined && number >= 0 ? Math.trunc(number) : undefined
}

function stringValue(value) {
  return typeof value === 'string' ? value : undefined
}

function objectValue(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function parseJsonObject(value) {
  if (typeof value !== 'string') return objectValue(value)
  const text = value.trim()
  if (!text.startsWith('{')) return undefined
  try {
    return objectValue(JSON.parse(text))
  } catch {
    return undefined
  }
}

function firstPath(value) {
  if (typeof value !== 'string') return undefined
  return value.split(/\r?\n/, 1)[0].trim() || undefined
}

function pathBasename(value) {
  if (typeof value !== 'string') return undefined
  const clean = value.split(/[?#]/, 1)[0].replace(/[\\/]+$/, '')
  const base = clean.split(/[\\/]/).pop()
  try {
    return base ? decodeURIComponent(base) : undefined
  } catch {
    return base || undefined
  }
}

function dataUrl(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!text.startsWith('data:')) return undefined
  const comma = text.indexOf(',')
  if (comma < 0) return undefined
  const head = text.slice(5, comma).split(';')
  if (head.pop()?.toLowerCase() !== 'base64') return undefined
  const mime = head[0] || undefined
  const data = text.slice(comma + 1).replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return undefined
  return { mime, data }
}

function validBase64(value) {
  if (typeof value !== 'string') return undefined
  const data = value.replace(/\s+/g, '')
  return /^[A-Za-z0-9+/]+={0,2}$/.test(data) ? data : undefined
}

function sniffImageMime(base64) {
  try {
    const bytes = Buffer.from(base64.slice(0, 64), 'base64')
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
    if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif'
    if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  } catch {
    /* Fall through to another source of MIME information. */
  }
  return undefined
}

function mimeFromName(name) {
  if (typeof name !== 'string') return undefined
  const ext = name.toLowerCase().split('.').pop()
  return {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', pdf: 'application/pdf',
    txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv',
    zip: 'application/zip', html: 'text/html', htm: 'text/html', xml: 'application/xml',
  }[ext]
}

function validMediaUri(value) {
  return typeof value === 'string' && /^media:[0-9a-f]{64}$/.test(value)
}

function attachmentName(entry, kind) {
  const name = stringValue(entry.name) || stringValue(entry.filename) || pathBasename(entry.path) || pathBasename(entry.url) || stringValue(entry.id)
  return (name || (kind === 'image' ? '图片' : '附件')).slice(0, 180)
}

// Turn one image/file/attachment entry into either an inline Rune file ref or
// a path attachment. Unknown external URLs are never treated as local files.
function resolveUserAttachment(entry, kind) {
  if (!entry || typeof entry !== 'object') return undefined
  const name = attachmentName(entry, kind)
  const declaredMime = stringValue(entry.mime) || stringValue(entry.mediaType)
  const forwardedUrl = stringValue(entry.url)
  let uri
  let mime = declaredMime

  const directUri = stringValue(entry.uri)
  if (validMediaUri(directUri)) {
    uri = directUri
  } else {
    const parsedUri = dataUrl(directUri)
    if (parsedUri) {
      uri = directUri
      mime = mime || parsedUri.mime
    }
  }
  if (!uri) {
    const parsedDataUrl = dataUrl(entry.dataUrl) || dataUrl(forwardedUrl)
    if (parsedDataUrl) {
      uri = 'data:' + (mime || parsedDataUrl.mime || 'application/octet-stream') + ';base64,' + parsedDataUrl.data
      mime = mime || parsedDataUrl.mime
    }
  }
  if (!uri) {
    const parsedData = dataUrl(entry.data)
    if (parsedData) {
      uri = entry.data.trim()
      mime = mime || parsedData.mime
    } else {
      const base64 = validBase64(entry.data)
      if (base64) {
        mime = mime || mimeFromName(name) || sniffImageMime(base64)
        uri = 'data:' + (mime || 'application/octet-stream') + ';base64,' + base64
      }
    }
  }
  if (uri) {
    if (!mime) {
      const data = dataUrl(uri)
      mime = (data && data.data && sniffImageMime(data.data)) || mimeFromName(name)
    }
    return {
      kind: 'file',
      file: {
        type: 'file', name, uri,
        ...(mime ? { mime } : {}),
        ...(forwardedUrl && !uri.startsWith(forwardedUrl) ? { url: forwardedUrl } : {}),
      },
    }
  }
  if (typeof entry.path === 'string' && entry.path.trim()) {
    const pathName = stringValue(entry.name) || stringValue(entry.filename) || pathBasename(entry.path) || name
    return {
      kind: 'path',
      attachment: {
        name: pathName, path: entry.path.trim(),
        ...(declaredMime ? { mime: declaredMime } : {}),
        ...(forwardedUrl ? { url: forwardedUrl } : {}),
      },
    }
  }
  return { kind: 'missing', name, ...(forwardedUrl ? { url: forwardedUrl } : {}) }
}

function cleanDiffPath(value) {
  let path = value.split('\t', 1)[0].trim()
  if (path.startsWith('"') && path.endsWith('"') && path.length > 1) path = path.slice(1, -1)
  if (path.startsWith('a/') || path.startsWith('b/')) path = path.slice(2)
  return path === '/dev/null' ? path : path || undefined
}

function diffPatchEntry(file, patch, status, additions, deletions) {
  const entry = { file }
  if (status === 'added' || status === 'deleted' || status === 'modified') entry.status = status
  if (Number.isFinite(additions) && additions >= 0) entry.additions = additions
  if (Number.isFinite(deletions) && deletions >= 0) entry.deletions = deletions
  if (patch && patch.trim()) entry.patch = patch
  return entry
}

function countPatchLines(lines) {
  let additions = 0, deletions = 0
  for (const line of lines) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions++
    else if (line.startsWith('-') && !line.startsWith('---')) deletions++
  }
  return { additions, deletions }
}

// Parse git/unified/apply_patch diffs without relying on file names appearing
// on dedicated events (some harnesses only emit diff.updated).
function parseDiffFiles(diff) {
  if (typeof diff !== 'string' || !diff.trim()) return []
  const lines = diff.replace(/\r\n?/g, '\n').split('\n')
  const out = []

  if (lines.some(line => DIFF_GIT.test(line))) {
    let section
    const flush = () => {
      if (!section) return
      const file = section.file || section.oldPath
      if (file && file !== '/dev/null') {
        out.push(diffPatchEntry(file, section.lines.join('\n'), section.status, section.additions, section.deletions))
      }
      section = undefined
    }
    for (const line of lines) {
      if (DIFF_GIT.test(line)) {
        flush()
        section = { lines: [line], file: undefined, oldPath: undefined, status: undefined, additions: 0, deletions: 0, inHunk: false }
        const match = /^diff --git (?:a\/)?(.+?) (?:b\/)?(.+)$/.exec(line)
        if (match) section.file = match[2].trim()
        continue
      }
      if (!section) continue
      section.lines.push(line)
      if (!section.inHunk) {
        if (line.startsWith('new file mode')) section.status = 'added'
        else if (line.startsWith('deleted file mode')) section.status = 'deleted'
        else if (line.startsWith('--- ')) {
          const path = cleanDiffPath(line.slice(4))
          if (path === '/dev/null') section.status = 'added'
          else if (path) section.oldPath = path
        } else if (line.startsWith('+++ ')) {
          const path = cleanDiffPath(line.slice(4))
          if (path === '/dev/null') section.status = 'deleted'
          else if (path) section.file = path
        } else if (DIFF_HUNK.test(line)) {
          section.inHunk = true
        }
      } else if (line.startsWith('+')) {
        section.additions++
      } else if (line.startsWith('-')) {
        section.deletions++
      }
    }
    flush()
    if (out.length) return out
  }

  const patchHeader = lines.findIndex(line => DIFF_ADD.test(line) || DIFF_UPDATE.test(line) || DIFF_DELETE.test(line))
  if (patchHeader >= 0) {
    let section
    const flush = () => {
      if (!section) return
      out.push(diffPatchEntry(section.file, section.lines.join('\n'), section.status, section.additions, section.deletions))
      section = undefined
    }
    for (let index = patchHeader; index < lines.length; index++) {
      const line = lines[index]
      const add = DIFF_ADD.exec(line)
      const update = DIFF_UPDATE.exec(line)
      const remove = DIFF_DELETE.exec(line)
      if (add || update || remove) {
        flush()
        section = {
          file: (add || update || remove)[1].trim(),
          status: add ? 'added' : remove ? 'deleted' : 'modified',
          lines: [line], additions: 0, deletions: 0,
        }
        continue
      }
      if (!section) continue
      section.lines.push(line)
      if (line.startsWith('+')) section.additions++
      else if (line.startsWith('-')) section.deletions++
    }
    flush()
    if (out.length) return out
  }

  let section
  const flush = () => {
    if (!section) return
    const { additions, deletions } = countPatchLines(section.body)
    out.push(diffPatchEntry(section.file, section.lines.join('\n'), section.status, additions, deletions))
    section = undefined
  }
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const next = lines[index + 1]
    if (line.startsWith('--- ') && next !== undefined && next.startsWith('+++ ')) {
      flush()
      const oldPath = cleanDiffPath(line.slice(4))
      const newPath = cleanDiffPath(next.slice(4))
      const file = newPath === '/dev/null' ? oldPath : newPath
      if (!file || file === '/dev/null') {
        index++
        continue
      }
      section = {
        file, lines: [line, next],
        status: oldPath === '/dev/null' ? 'added' : newPath === '/dev/null' ? 'deleted' : 'modified',
        body: [],
      }
      index++
      continue
    }
    if (!section) continue
    section.lines.push(line)
    if (DIFF_HUNK.test(line) || section.body.length) section.body.push(line)
  }
  flush()
  return out
}

function fileEntriesFromEvent(event) {
  const diff = typeof event.diff === 'string' ? event.diff : ''
  const parsed = parseDiffFiles(diff)
  const map = new Map()
  const remember = (path, update = {}) => {
    if (typeof path !== 'string' || !path.trim()) return
    const file = path.trim()
    const previous = map.get(file) || { file }
    const merged = { ...previous }
    for (const [key, value] of Object.entries(update)) {
      if (value !== undefined && value !== null && value !== '') merged[key] = value
    }
    map.set(file, merged)
  }

  for (const entry of parsed) remember(entry.file, entry)
  if (Array.isArray(event.files)) {
    for (const path of event.files) remember(path)
  }
  if (Array.isArray(event.fileChanges)) {
    for (const change of event.fileChanges) {
      if (!change || typeof change !== 'object') continue
      remember(change.path || change.file, {
        additions: nonNegativeInt(change.added ?? change.additions),
        deletions: nonNegativeInt(change.removed ?? change.deletions),
        status: ['added', 'deleted', 'modified'].includes(change.status) ? change.status : undefined,
      })
    }
  }

  const entries = [...map.values()]
  if (diff.trim() && entries.length && !parsed.length) {
    let additions = 0, deletions = 0
    for (const line of diff.replace(/\r\n?/g, '\n').split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) additions++
      else if (line.startsWith('-') && !line.startsWith('---')) deletions++
    }
    const first = entries[0]
    first.patch = diff
    first.status = first.status || (additions && !deletions ? 'added' : 'modified')
    first.additions ??= additions
    first.deletions ??= deletions
  }
  return entries.map(entry => {
    const clean = { file: entry.file }
    if (entry.status) clean.status = entry.status
    if (entry.additions !== undefined) clean.additions = entry.additions
    if (entry.deletions !== undefined) clean.deletions = entry.deletions
    if (entry.patch) clean.patch = entry.patch
    return clean
  })
}

const TOOL_NAME_ALIASES = {
  bash: 'bash', sh: 'bash', shell: 'bash', pwsh: 'bash', powershell: 'bash',
  exec: 'bash', terminal: 'bash', command: 'bash',
  run_command: 'bash', exec_command: 'bash', execute_command: 'bash',
  run_shell_command: 'bash', shell_command: 'bash', run_terminal_cmd: 'bash',
  read: 'read', read_file: 'read', read_text_file: 'read', view: 'read',
  view_file: 'read', cat: 'read', open_file: 'read',
  write: 'write', write_file: 'write', write_to_file: 'write',
  create_file: 'write', create: 'write',
  edit: 'edit', edit_file: 'edit', replace_file_content: 'edit',
  multi_edit: 'edit', multiedit: 'edit', replace: 'edit', sed_file: 'edit',
  patch: 'apply_patch', apply_patch: 'apply_patch',
  grep: 'grep', grep_search: 'grep', search: 'grep', search_files: 'grep',
  ripgrep: 'grep', search_content: 'grep',
  glob: 'glob', find_files: 'glob', find_by_name: 'glob', list_files: 'glob',
  list_dir: 'glob', ls: 'glob',
  webfetch: 'webfetch', web_fetch: 'webfetch', fetch: 'webfetch', open_browser_url: 'webfetch',
  websearch: 'websearch', web_search: 'websearch', search_web: 'websearch',
  todowrite: 'todowrite', todo_write: 'todowrite', update_plan: 'todowrite', update_steps: 'todowrite',
  task: 'task', subagent: 'task', invoke_subagent: 'task', agent: 'task',
  skill: 'skill', question: 'question', ask_user: 'question', ask_question: 'question',
}

const TOOL_KIND_NAMES = {
  execute: 'bash', read: 'read', edit: 'edit', delete: 'edit', move: 'edit',
  search: 'grep', fetch: 'webfetch',
}

// Codex native collaboration tools reach the bridge as snake_case toolNames
// (live camelCase is already unified by the gateway) with toolKind
// `collabAgentToolCall` / `subAgentActivity` and a JSON detail carrying
// `action`. Rune only presents `task` as a subagent (session-view rules:
// task -> subagent, Subagents category), so spawn_agent must map to `task`;
// the other actions keep their own names to avoid one fake subagent card per
// operation on the same child.
const COLLAB_ACTIONS = {
  spawnagent: 'spawn_agent', spawn_agent: 'spawn_agent',
  sendinput: 'send_input', send_input: 'send_input',
  sendmessage: 'send_message', send_message: 'send_message',
  wait: 'wait_agent', waitagent: 'wait_agent', wait_agent: 'wait_agent',
  closeagent: 'close_agent', close_agent: 'close_agent',
  resumeagent: 'resume_agent', resume_agent: 'resume_agent',
  followuptask: 'followup_task', followup_task: 'followup_task',
  interruptagent: 'interrupt_agent', interrupt_agent: 'interrupt_agent',
  listagents: 'list_agents', list_agents: 'list_agents',
  subagentactivity: 'subagent_activity', subagent_activity: 'subagent_activity',
}
const COLLAB_TOOL_KINDS = new Set(['collabagenttoolcall', 'subagentactivity'])

function collabAction(rawName, toolKind, parsedInput) {
  const kind = typeof toolKind === 'string' ? toolKind.toLowerCase() : ''
  if (kind === 'subagentactivity') return 'subagent_activity'
  const raw = typeof rawName === 'string' ? rawName.trim().toLowerCase() : ''
  const tail = raw.includes('.') ? raw.slice(raw.lastIndexOf('.') + 1) : raw
  const fromRaw = COLLAB_ACTIONS[tail]
  const field = parsedInput && typeof parsedInput.action === 'string'
    ? COLLAB_ACTIONS[parsedInput.action.trim().toLowerCase()] : undefined
  if (COLLAB_TOOL_KINDS.has(kind)) return field || fromRaw
  return tail === 'wait' ? undefined : fromRaw
}

function collabActionOfEvent(event) {
  if (!event || typeof event !== 'object') return undefined
  return collabAction(event.toolName || event.name || event.title, event.toolKind, parseJsonObject(event.detail))
}

function collabResultText(action, parsed) {
  if (!parsed) return undefined
  if (action === 'spawn_agent') {
    if (typeof parsed.task_name === 'string' && parsed.task_name) return '已启动子代理：' + parsed.task_name
    if (Array.isArray(parsed.receiverThreadIds) && parsed.receiverThreadIds.length) return '子代理已启动'
    return undefined
  }
  if (action === 'wait_agent' && typeof parsed.message === 'string' && parsed.message) return parsed.message
  if (action === 'list_agents' && Array.isArray(parsed.agents)) {
    const names = parsed.agents.map(entry => {
      if (typeof entry === 'string') return entry
      const row = objectValue(entry)
      return row ? (stringValue(row.task_name) || stringValue(row.name) || stringValue(row.agentPath) || stringValue(row.path)) : undefined
    }).filter(Boolean)
    return names.length ? names.join('\n') : undefined
  }
  return undefined
}

// CMC cross-harness dispatches and their completion receipts (gateway
// `tool.completed` events carrying `subagentReceipt`, itemIds
// `subagent-notification:<childId>` / `subagent-batch:<batchId>`) reuse the
// same Rune `task` card as native spawns. A card only gains
// `metadata.sessionId` (via scope.sessionId) when the events carry a real,
// openable child thread id; verified receipt fields only, never invented.
function toolNameTail(rawName) {
  const raw = typeof rawName === 'string' ? rawName.trim().toLowerCase().replace(/^mcp tool\s+/, '') : ''
  let tail = raw.split(/[./]/).at(-1) ?? raw
  if (tail.startsWith('mcp__')) tail = tail.split('__').at(-1) ?? tail
  return tail
}

export function dispatchActionOfEvent(event) {
  if (!event || typeof event !== 'object') return undefined
  const tail = toolNameTail(event.toolName || event.name || event.title)
  if (tail === 'cross_harness_start' || tail === 'cross_harness_followup') return 'start'
  if (tail === 'cross_harness_batch_start') return 'batch_start'
  return undefined
}

export function deferredToolEvents(events) {
  const calls = new Set(events.filter(event => event.type === 'tool.started' && dispatchActionOfEvent(event))
    .map(event => event.itemId).filter(Boolean))
  return events.filter(event => {
    if (!event.detailsDeferred || !event.eventId) return false
    if (calls.has(event.itemId)) {
      return event.type === 'tool.started' || event.type === 'tool.output' || event.type === 'tool.completed'
    }
    // Older OpenCode ACP records used the whole command as both tool name and
    // title. Recover the structured input before rendering ambiguous rows.
    return event.type === 'tool.started' && event.threadId?.startsWith('opencode-') &&
      !event.command && !event.toolKind && !event.detail && event.toolName === event.title &&
      /\s/.test(event.toolName || '') && !/^mcp(?:\s|[._])/i.test(event.toolName)
  })
}

function linkableId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value.trim()) ? value.trim() : undefined
}

function receiptRecordOf(value) {
  const pick = candidate => {
    const row = objectValue(candidate)
    if (!row) return undefined
    if (typeof row.taskId === 'string' && row.taskId) return row
    if (typeof row.batchId === 'string' && Array.isArray(row.tasks)) return row
    if (typeof row.task_name === 'string' || typeof row.taskName === 'string' ||
      (typeof row.childId === 'string' && row.childId)) return row
    if (typeof row.action === 'string' && (row.status || row.agentsStates || row.receiverThreadIds)) return row
    return undefined
  }
  const direct = pick(value) || pick(objectValue(value)?.structuredContent)
  if (direct) return direct
  const content = Array.isArray(objectValue(value)?.content) ? value.content : undefined
  if (content) {
    for (const part of content) {
      const row = objectValue(part)
      if (!row || typeof row.text !== 'string') continue
      const inner = parseJsonObject(row.text)
      const found = pick(inner) || pick(objectValue(inner)?.structuredContent)
      if (found) return found
    }
  }
  return undefined
}

function receiptOfText(text) {
  const parsed = parseJsonObject(text)
  return parsed ? receiptRecordOf(parsed) : undefined
}

function dispatchChildId(receipt) {
  const threadId = linkableId(receipt?.threadId)
  return linkableId(receipt?.childId) || (threadId !== receipt?.parentThreadId ? threadId : undefined)
}

function spawnChildId(detail) {
  const receivers = Array.isArray(detail?.receiverThreadIds) ? detail.receiverThreadIds.map(linkableId).filter(Boolean) : []
  return receivers.length === 1 ? receivers[0] : undefined
}

const START_STATE_LABELS = {
  starting: '启动中', running: '运行中', waiting_approval: '等待审批', completed: '已完成',
  failed: '失败', error: '失败', interrupted: '已停止', cancelled: '已停止', canceled: '已停止',
  stopped: '已停止', queued: '等待中', pending: '等待中',
}

function startReceiptText(receipt) {
  if (!receipt) return undefined
  const modelRaw = stringValue(receipt.actualModel) || stringValue(receipt.model) || ''
  const model = modelRaw.includes('::') ? modelRaw.slice(modelRaw.indexOf('::') + 2) : modelRaw
  const state = stringValue(receipt.state)
  const parts = ['已创建子代理', model, stringValue(receipt.effort),
    state ? (START_STATE_LABELS[state] || state) : undefined].filter(Boolean)
  return parts.join(' · ')
}

function subagentReceiptChildId(event) {
  const receipt = objectValue(event?.subagentReceipt)
  const childLine = /^子任务会话：([^\r\n]+)/m.exec(event.detail ?? '')
  const fromReceipt = linkableId(receipt?.childId) || linkableId(childLine?.[1])
  if (fromReceipt) return fromReceipt
  const taskId = subagentReceiptTaskId(event)
  const sourceId = linkableId(objectValue(event?.messageSource)?.threadId)
  if (sourceId && sourceId !== taskId) return sourceId
  const itemId = typeof event?.itemId === 'string' ? event.itemId : ''
  if (itemId.startsWith('subagent-notification:')) {
    const suffix = linkableId(itemId.slice('subagent-notification:'.length).split('|')[0])
    if (suffix && suffix !== taskId) return suffix
  }
  return undefined
}

function subagentReceiptTaskId(event) {
  const taskLine = /^子任务：([^\r\n]+)/m.exec(event.detail ?? '')
  return linkableId(event.subagentReceipt?.taskId) || linkableId(taskLine?.[1])
}

function subagentReceiptEventOf(event) {
  if (!event || typeof event !== 'object') return undefined
  const itemId = typeof event.itemId === 'string' ? event.itemId : ''
  if (itemId.startsWith('subagent-batch:'))
    return { batch: true, batchId: linkableId(itemId.slice('subagent-batch:'.length)) }
  if (itemId.startsWith('subagent-notification:') || objectValue(event.subagentReceipt)) {
    return { batch: false, childId: subagentReceiptChildId(event), taskId: subagentReceiptTaskId(event) }
  }
  return undefined
}

function canonicalToolName(rawName, toolKind, parsedInput) {
  const raw = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : ''
  const lower = raw.toLowerCase()
  const tail = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : lower
  const collab = collabAction(raw, toolKind, parsedInput)
  if (collab === 'spawn_agent') return 'task'
  if (collab) return collab
  if (dispatchActionOfEvent({ toolName: raw }) === 'start') return 'task'
  const mapped = TOOL_NAME_ALIASES[lower] || TOOL_NAME_ALIASES[tail]
  if (mapped) return mapped
  const kind = typeof toolKind === 'string' ? toolKind.toLowerCase() : ''
  if (TOOL_KIND_NAMES[kind]) return TOOL_KIND_NAMES[kind]
  if (parsedInput && !/^mcp[._]/i.test(raw)) {
    const command = parsedInput.command ?? parsedInput.cmd ?? parsedInput.CommandLine ?? parsedInput.command_line
    const path = pathFromInput(parsedInput)
    const url = parsedInput.url ?? parsedInput.Url
    const pattern = parsedInput.pattern ?? parsedInput.query
    const editing = parsedInput.oldString != null || parsedInput.newString != null || parsedInput.old_string != null ||
      parsedInput.new_string != null || Array.isArray(parsedInput.edits) || Array.isArray(parsedInput.changes)
    if (lower === 'execute' || tail === 'execute') return parsedInput.code && !command ? 'execute' : 'bash'
    if (typeof command === 'string' || Array.isArray(command)) return 'bash'
    if (parsedInput.patchText != null || parsedInput.patch != null) return 'apply_patch'
    if (Array.isArray(parsedInput.todos) || Array.isArray(parsedInput.plan)) return 'todowrite'
    if (Array.isArray(parsedInput.questions)) return 'question'
    if (parsedInput.description && (parsedInput.prompt != null || parsedInput.subagent_type || parsedInput.agent)) return 'task'
    if (url && !path) return 'webfetch'
    if (path) {
      if (editing) return 'edit'
      if (typeof (parsedInput.content ?? parsedInput.contents) === 'string') return 'write'
      if (pattern) return 'grep'
      return 'read'
    }
    if (pattern) return 'grep'
  }
  return singleLineToolName(raw)
}

function pathFromInput(input) {
  return firstPath(input.filePath) || firstPath(input.file_path) || firstPath(input.path) ||
    firstPath(input.Path) || firstPath(input.TargetFile) || firstPath(input.AbsolutePath) || firstPath(input.notebook_path)
}

function normalizeToolInput(event, name, files) {
  const detail = stringValue(event.detail)
  const parsed = parseJsonObject(detail)
  let input
  if (parsed) {
    input = { ...parsed }
    if (!input.filePath) {
      const path = pathFromInput(parsed)
      if (path) input.filePath = path
    }
    const command = parsed.command ?? parsed.cmd ?? parsed.CommandLine ?? parsed.command_line
    if (typeof command === 'string' && !input.command) input.command = command
    else if (Array.isArray(command) && command.every(part => typeof part === 'string') && !input.command) input.command = command.join(' ')
    const content = parsed.content ?? parsed.contents
    if (typeof content === 'string' && input.content === undefined) input.content = content
    const oldString = parsed.oldString ?? parsed.old_string ?? parsed.oldText
    const newString = parsed.newString ?? parsed.new_string ?? parsed.newText
    if (typeof oldString === 'string' && input.oldString === undefined) input.oldString = oldString
    if (typeof newString === 'string' && input.newString === undefined) input.newString = newString
    if (typeof parsed.prompt !== 'string') {
      const prompt = parsed.Prompt ?? parsed.instructions
      if (typeof prompt === 'string') input.prompt = prompt
    }
    const pattern = parsed.pattern ?? parsed.query
    if (typeof pattern === 'string' && !input.pattern && /grep|search|glob/i.test(name)) input.pattern = pattern
    const include = parsed.include ?? parsed.glob
    if (typeof include === 'string' && !input.include && name === 'grep') input.include = include
    const url = parsed.url ?? parsed.Url
    if (typeof url === 'string' && !input.url) input.url = url
    const description = parsed.description ?? parsed.Description
    if (typeof description === 'string' && !input.description) input.description = description
    const agent = parsed.agent ?? parsed.subagent_type
    if (typeof agent === 'string' && !input.agent && /task|subagent/i.test(name)) input.agent = agent
    const collab = collabActionOfEvent(event)
    if (collab) {
      if (typeof parsed.message === 'string' && typeof input.prompt !== 'string') input.prompt = parsed.message
      if (collab === 'spawn_agent') {
        const agentType = parsed.agent_type ?? parsed.agent ?? parsed.subagent_type
        if (typeof agentType === 'string' && !input.agent) input.agent = agentType
        if (typeof input.description !== 'string' || !input.description) {
          const promptLine = typeof input.prompt === 'string'
            ? input.prompt.split(/\r?\n/).map(line => line.trim()).find(Boolean)?.slice(0, 80)
            : undefined
          const description = (typeof parsed.task_name === 'string' && parsed.task_name) || promptLine || stringValue(event.title)
          if (description) input.description = description
        }
        // Codex thread ids (receiverThreadIds / agentThreadId) are not Rune
        // session ids; never expose one as `sessionID`, which Rune would
        // render as a link to a nonexistent child session.
        delete input.sessionID
      } else if ((typeof input.description !== 'string' || !input.description) && stringValue(event.title)) {
        input.description = event.title
      }
    }
    const dispatch = dispatchActionOfEvent(event)
    if (dispatch) {
      if (typeof parsed.text === 'string' && typeof input.prompt !== 'string') input.prompt = parsed.text
      const role = parsed.role ?? parsed.need
      if (typeof role === 'string' && !input.agent) input.agent = role
      if (dispatch === 'start') {
        if (typeof input.description !== 'string' || !input.description) {
          const promptLine = typeof input.prompt === 'string'
            ? input.prompt.split(/\r?\n/).map(line => line.trim()).find(Boolean)?.slice(0, 80)
            : undefined
          const description = (typeof parsed.label === 'string' && parsed.label) || promptLine || stringValue(event.title)
          if (description) input.description = description
        }
      } else if (typeof input.description !== 'string' || !input.description) {
        const firstLabel = Array.isArray(parsed.tasks) ? stringValue(objectValue(parsed.tasks[0])?.label) : undefined
        const description = firstLabel ||
          (Array.isArray(parsed.tasks) && parsed.tasks.length ? `批量派发 · ${parsed.tasks.length} 项` : undefined) ||
          stringValue(event.title)
        if (description) input.description = description
      }
      delete input.sessionID
    }
  } else if (detail) {
    input = name === 'bash' ? { command: detail } : { detail: detail.slice(0, 4096) }
  } else {
    input = {}
  }

  const command = stringValue(event.command)
  if (command && !input.command) input.command = command
  // AGY ACP embeds the command line or "File <path>" directly in toolName/title
  // with an empty detail; recover the structured field so Rune renders cleanly.
  const rawLabel = (stringValue(event.toolName) || stringValue(event.name) || stringValue(event.title) || '').trim()
  if (name === 'bash' && !input.command && rawLabel && !/^(?:bash|sh|shell|pwsh|powershell|exec|execute|terminal|command|run_command|exec_command|execute_command|run_shell_command|shell_command|run_terminal_cmd|cmc|工具)$/i.test(rawLabel)) {
    input.command = rawLabel
  }
  if (name === 'read' && !input.filePath && !input.path && /^File\s+(.+)$/i.test(rawLabel)) {
    const filePath = /^File\s+(.+)$/i.exec(rawLabel)[1].trim()
    if (filePath) input.filePath = filePath
  }
  if (!input.detail && !parsed && rawLabel !== name && singleLineToolName(rawLabel) === name) {
    input.detail = rawLabel
  }
  if (files.length) {
    if (!input.filePath && !input.path) {
      if (name === 'read' || name === 'write' || name === 'edit' || /file/i.test(name) || !input.command) {
        input.filePath = files[0]
      }
    }
    if (!Array.isArray(input.files) && files.length > 1) input.files = files
  }
  if (name === 'bash') {
    if (!input.command) {
      const fallback = pathFromInput(input) || input.detail
      if (typeof fallback === 'string' && fallback) input.command = fallback
    }
    delete input.detail
  } else if (!parsed && !detail && typeof input.detail === 'string' && !input.detail.trim()) {
    delete input.detail
  }
  return input
}

function initialToolMetadata(event) {
  const metadata = {}
  if (typeof event.toolKind === 'string' && event.toolKind) metadata.toolKind = event.toolKind
  const exitCode = finiteNumber(event.exitCode)
  if (exitCode !== undefined) {
    metadata.exit = Math.trunc(exitCode)
    metadata.exitCode = exitCode
  }
  const durationMs = finiteNumber(event.durationMs)
  if (durationMs !== undefined) metadata.durationMs = durationMs
  return metadata
}

function mergeMetadataFiles(record, entries) {
  if (!entries.length) return
  const metadata = record.part.state.metadata || (record.part.state.metadata = {})
  const previous = Array.isArray(metadata.files) ? metadata.files : []
  const map = new Map()
  for (const entry of previous) {
    if (entry && typeof entry.file === 'string') map.set(entry.file, { ...entry })
  }
  for (const entry of entries) {
    if (!entry || typeof entry.file !== 'string') continue
    const existing = map.get(entry.file)
    const merged = { ...(existing || {}), ...entry }
    if (!entry.patch && existing?.patch) merged.patch = existing.patch
    if (entry.additions === undefined && existing?.additions !== undefined) merged.additions = existing.additions
    if (entry.deletions === undefined && existing?.deletions !== undefined) merged.deletions = existing.deletions
    if (!entry.status && existing?.status) merged.status = existing.status
    map.set(entry.file, merged)
  }
  metadata.files = [...map.values()]
}

function formatMissingAttachment(entry, kind) {
  const name = entry?.name
  if (kind === 'image') return name && name !== '图片' ? `[图片] ${name}` : '[图片]'
  return name && name !== '附件' ? `[附件] ${name}` : '[附件]'
}

function buildUserMessage(event, time, nextId) {
  const textParts = []
  const replyText = questionReplyText(event.questionReplies)
  const rawText = replyText || (Array.isArray(event.questionReplies) && event.questionReplies.some(item => item?.isSecret || item?.is_secret)
    ? '' : typeof event.text === 'string' ? event.text : typeof event.content === 'string' ? event.content : '')
  const files = []
  const metadataAttachments = []
  const missing = []
  const seenFiles = new Set()
  const seenPaths = new Set()

  const addEntry = (entry, kind) => {
    const resolved = resolveUserAttachment(entry, kind)
    if (!resolved) return
    if (resolved.kind === 'file') {
      const file = resolved.file
      const key = [file.name, file.uri].join('\0')
      if (seenFiles.has(key)) return
      seenFiles.add(key)
      files.push(file)
    } else if (resolved.kind === 'path') {
      const attachment = resolved.attachment
      if (!seenPaths.has(attachment.path)) {
        seenPaths.add(attachment.path)
        metadataAttachments.push(attachment)
      }
      missing.push({ name: attachment.name, kind })
    } else {
      missing.push({ name: resolved.name, kind })
    }
  }
  if (Array.isArray(event.images)) for (const entry of event.images) addEntry(entry, 'image')
  if (Array.isArray(event.files)) for (const entry of event.files) addEntry(entry, 'file')
  if (Array.isArray(event.attachments)) for (const entry of event.attachments) addEntry(entry, 'attachment')

  let text = rawText
  const additions = []
  for (const item of missing) {
    const name = item.name && item.name !== '图片' && item.name !== '附件' ? item.name : ''
    if (name && text.includes(name)) continue
    const line = formatMissingAttachment(item, item.kind)
    if (!additions.includes(line) && !text.includes(line)) additions.push(line)
  }
  if (additions.length) text = [text, ...additions].filter(Boolean).join('\n')
  if (!text && Array.isArray(event.questionReplies) && event.questionReplies.length &&
    event.questionReplies.some(item => item?.isSecret || item?.is_secret))
    text = '已回答敏感问题'
  if (!text && !files.length && !metadataAttachments.length) return undefined

  return {
    type: 'user',
    id: nextId(),
    text,
    time: { created: time },
    ...(files.length ? { files } : {}),
    ...(metadataAttachments.length ? { metadata: { attachments: metadataAttachments } } : {}),
  }
}

function planTool(event) {
  if (typeof event.text !== 'string') return
  const states = { '✓': 'completed', '进行中': 'in_progress', '待开始': 'pending', '失败': 'cancelled', '跳过': 'cancelled' }
  const todos = event.text.split(/\r?\n/).flatMap(line => {
    const match = /^(✓|进行中|待开始|失败|跳过)\s+(.+)$/.exec(line.trim())
    return match ? [{ content: match[2], status: states[match[1]] }] : []
  })
  if (!todos.length) return
  const identity = event.eventId || [event.turnId, event.createdAt, event.text]
  return { id: historyMessageId(event.threadId || '', 'plan', identity), name: 'todowrite', input: { todos } }
}

export function transcript(events, sessionID) {
  const input = Array.isArray(events) ? events : []
  const firstRequests = new Map()
  if (sessionID) {
    for (const event of input) {
      if (event?.type !== 'user.message' || event.questionReplyId || event.steer || parentQuestionNotice(event.text) || event.status === 'queued' || !event.turnId || firstRequests.has(event.turnId)) continue
      firstRequests.set(event.turnId, runeInboxId(sessionID, event.requestId))
    }
  }
  // Live subAgentActivity items repeat a spawn_agent call for the same
  // child; collect the spawned Codex thread ids first so those activity
  // items never become a second visible part.
  const collabSpawnThreadIds = new Set()
  for (const event of input) {
    if (collabActionOfEvent(event) !== 'spawn_agent') continue
    const parsed = parseJsonObject(event?.detail)
    if (!parsed) continue
    if (Array.isArray(parsed.receiverThreadIds)) {
      for (const id of parsed.receiverThreadIds) if (typeof id === 'string' && id) collabSpawnThreadIds.add(id)
    }
    const states = objectValue(parsed.agentsStates)
    if (states) for (const id of Object.keys(states)) collabSpawnThreadIds.add(id)
    if (typeof parsed.agentThreadId === 'string' && parsed.agentThreadId) collabSpawnThreadIds.add(parsed.agentThreadId)
  }
  const identifiedReplies = new Set()
  const replyOccurrences = new Map()
  const data = []
  const seenEventIds = new Set()
  const seenUserRequests = new Set()
  const finishedTurns = new Set()
  const finishedSteps = new Map()
  const tools = new Map()
  const taskByChildId = new Map()
  const taskByRound = new Map()
  const taskByTaskId = new Map()
  const dispatchedBatches = new Set()
  const running = new Map()
  let sequence = 0
  let stepSequence = 0
  let toolOrdinal = 0
  let turnSequence = 0
  let clock = 0
  let step = null
  let pendingError = null
  let activeTurnId
  let activePromptId
  let activePromptIsQuestion = false
  let activeTurnClosed = false
  let turnTextParts = []
  let turnReasoning = new Map()
  const turnFinals = new Map()
  let activeFinal

  const nextMessageId = () => 'msg_' + String(++sequence).padStart(8, '0')

  const eventTime = event => {
    const parsed = Date.parse(event?.createdAt ?? event?.updatedAt)
    if (Number.isFinite(parsed)) clock = Math.max(clock, parsed)
    return clock
  }

  const applySnapshot = targetStep => {
    if (!targetStep) return
    const files = [...new Set([...targetStep.changedFiles, ...(targetStep.diffFiles ? [...targetStep.diffFiles] : [])])]
    if (files.length) targetStep.message.snapshot = { files }
    else delete targetStep.message.snapshot
  }

  const sealTextStreams = targetStep => {
    if (targetStep) targetStep.textStreams.clear()
  }

  const sealReasoningStreams = (targetStep, time) => {
    if (!targetStep) return
    for (const record of targetStep.reasoningStreams.values()) {
      if (!record.part.time.completed) record.part.time.completed = time
      record.complete = true
    }
    targetStep.reasoningStreams.clear()
  }

  const beginStep = created => {
    if (step) return step
    const message = { type: 'assistant', id: nextMessageId(), time: { created }, content: [] }
    const inboxID = firstRequests.get(activeTurnId)
    if (inboxID && !activePromptIsQuestion && !identifiedReplies.has(inboxID)) {
      identifiedReplies.add(inboxID)
      message[persistedMessageId] = runeAssistantId(inboxID)
    } else if (sessionID && (activePromptId || activeTurnId)) {
      const anchor = activePromptId ?? activeTurnId
      const ordinal = replyOccurrences.get(anchor) ?? 0
      replyOccurrences.set(anchor, ordinal + 1)
      message[persistedMessageId] = historyMessageId(sessionID, 'assistant', [anchor, ordinal])
    }
    data.push(message)
    step = {
      message, created, lastAt: created, sequence: ++stepSequence,
      changedFiles: new Set(), diffFiles: undefined, diffTool: undefined, fileTool: undefined,
      textStreams: new Map(), reasoningStreams: new Map(),
    }
    return step
  }

  const ensureStep = time => {
    const targetStep = beginStep(time)
    targetStep.lastAt = Math.max(targetStep.lastAt, time)
    return targetStep
  }

  const closeStep = time => {
    if (!step) return
    sealTextStreams(step)
    sealReasoningStreams(step, time)
    if (step.message.time.completed === undefined) step.message.time.completed = time
    applySnapshot(step)
    step = null
  }

  const recordAliases = (record, event) => {
    if (typeof event.itemId === 'string' && event.itemId) {
      record.itemId = event.itemId
      tools.set(event.itemId, record)
    }
    if (typeof event.commandId === 'string' && event.commandId) {
      record.commandId = event.commandId
      tools.set(event.commandId, record)
    }
  }

  const findTool = (event, allowFallback = true) => {
    if (typeof event.itemId === 'string' && event.itemId && tools.has(event.itemId)) return tools.get(event.itemId)
    if (typeof event.commandId === 'string' && event.commandId && tools.has(event.commandId)) return tools.get(event.commandId)
    if (allowFallback && !event.itemId && !event.commandId && running.size) return running.values().next().value
    return undefined
  }

  const addRunning = record => {
    if (!record.completed) running.set(record.key, record)
  }

  const linkTaskChild = (record, childId) => {
    const clean = linkableId(childId)
    if (!record || !clean) return
    const metadata = record.part.state.metadata || (record.part.state.metadata = {})
    metadata.sessionID = sessionId(clean)
    record.part[taskLink] = { ...record.part[taskLink], childId: clean }
    taskByChildId.set(clean, record)
    record.childId = clean
  }

  const completeRecord = (record, time, ok, detail, status) => {
    if (record.completed) return
    const part = record.part
    const state = part.state
    const eventDetail = typeof detail === 'string' ? detail : detail == null ? '' : String(detail)
    if (ok) {
      state.status = 'completed'
      const result = eventDetail || record.output
      if (result) state.content = [{ type: 'text', text: result }]
      else delete state.content
      delete state.error
    } else {
      state.status = 'error'
      const message = eventDetail || record.output || String(status || 'error')
      state.error = { message }
      if (record.output && record.output !== message) state.content = [{ type: 'text', text: record.output }]
      else delete state.content
    }
    part.time.completed = time
    record.completed = true
    running.delete(record.key)
  }

  const failRunningTools = (time, message) => {
    for (const record of [...running.values()]) {
      const part = record.part
      if (part.state.status === 'running') {
        part.state.status = 'error'
        part.state.error = { message }
        part.time.completed = time
      }
      record.completed = true
      running.delete(record.key)
    }
  }

  const applyTerminalError = (time, info) => {
    if (!step) beginStep(time)
    step.message.error = {
      type: info?.type || 'error',
      message: info?.message || 'CMC 执行失败',
    }
  }

  const rememberFinal = (part, target) => {
    activeFinal = { part, target, reasoning: turnReasoning }
    if (activeTurnId) turnFinals.set(activeTurnId, activeFinal)
  }

  const appendFinalText = (time, fullText) => {
    const finalText = typeof fullText === 'string' ? fullText : ''
    if (!finalText.trim()) return
    const trimmedFinal = finalText.trim()
    const existing = turnTextParts.filter(part => part.native?.phase !== 'commentary' && typeof part.text === 'string' && part.text.trim())
    const matching = existing.findLast(part => {
      const value = part.text.trim()
      return value === trimmedFinal || value.endsWith('\n' + trimmedFinal) || value.endsWith(trimmedFinal)
    })
    if (matching) {
      matching.native = { phase: 'final_answer' }
      return
    }
    const joined = existing.map(part => part.text.trim()).join('\n')
    if (joined === trimmedFinal) return
    const lastPart = existing[existing.length - 1]
    if (lastPart && finalText.startsWith(lastPart.text)) {
      if (finalText.length <= lastPart.text.length) return
      lastPart.text = finalText
      lastPart.native = { phase: 'final_answer' }
      return
    }
    let suffix = finalText
    if (joined && finalText.trim().startsWith(joined)) {
      const index = finalText.indexOf(joined)
      if (index >= 0) {
        const rawJoined = existing.map(part => part.text).join('\n')
        if (finalText.startsWith(rawJoined)) suffix = finalText.slice(rawJoined.length)
      }
    }
    if (!suffix.trim()) return
    if (joined && suffix.trim() === joined) return
    const targetStep = ensureStep(time)
    const part = { type: 'text', text: suffix, native: { phase: 'final_answer' } }
    targetStep.message.content.push(part)
    turnTextParts.push(part)
    rememberFinal(part, targetStep.message.content)
  }

  const finishTurnBoundary = time => {
    if (pendingError) {
      applyTerminalError(time, pendingError)
      pendingError = null
    }
    failRunningTools(time, '未收到工具结果')
    closeStep(time)
  }

  const applyEvent = (event, time) => {
    const type = event.type
    if (type === 'user.message') {
      if (event.status === 'queued') return
      const question = questionReplyKey(event.questionReplyId)
      if (parentQuestionNotice(event.text)) return
      if (question && event.userVisible === false) return
      const requestId = typeof event.requestId === 'string' ? event.requestId : undefined
      const identity = question ? 'question:' + question
        : requestId || event.itemId || event.eventId
      if (identity) {
        if (seenUserRequests.has(identity)) return
        seenUserRequests.add(identity)
        if (seenUserRequests.size > 4096) seenUserRequests.delete(seenUserRequests.values().next().value)
      }
      const eventTurnId = typeof event.turnId === 'string' ? event.turnId : undefined
      if (!activeTurnId || activeTurnClosed || (eventTurnId && activeTurnId && eventTurnId !== activeTurnId)) {
        if (pendingError || (activeTurnId && !activeTurnClosed)) finishTurnBoundary(time)
        pendingError = null
        turnSequence++
        activeTurnId = eventTurnId
        activeTurnClosed = false
        turnTextParts = []
        turnReasoning = new Map()
        activeFinal = undefined
      }
      sealTextStreams(step)
      sealReasoningStreams(step, time)
      closeStep(time)
      const message = buildUserMessage(event, time, nextMessageId)
      if (!message) return
      activePromptId = sessionID && identity
        ? ((question ? undefined : runeInboxId(sessionID, requestId, true)) ?? historyMessageId(sessionID, 'user', identity))
        : undefined
      activePromptIsQuestion = Boolean(question)
      if (activePromptId) message[persistedMessageId] = activePromptId
      data.push(message)
      step = null
      return
    }
    if (type === 'turn.started') {
      const turnId = typeof event.turnId === 'string' ? event.turnId : undefined
      if (turnId && (activeTurnId === turnId || finishedTurns.has(turnId))) return
      if (pendingError || (activeTurnId && !activeTurnClosed)) finishTurnBoundary(time)
      else {
        failRunningTools(time, '未收到工具结果')
        closeStep(time)
      }
      turnSequence++
      activeTurnId = turnId
      activePromptId = undefined
      activePromptIsQuestion = false
      activeTurnClosed = false
      turnTextParts = []
      turnReasoning = new Map()
      activeFinal = undefined
      pendingError = null
      step = null
      return
    }
    if (type === 'message.delta') {
      const text = typeof event.text === 'string' ? event.text : typeof event.delta === 'string' ? event.delta : ''
      if (!text) return
      if (!step) ensureStep(time)
      else step.lastAt = Math.max(step.lastAt, time)
      sealReasoningStreams(step, time)
      const phase = TEXT_PHASES.has(event.phase) ? event.phase : undefined
      const itemId = event.itemId != null ? String(event.itemId) : ''
      const key = itemId ? 'item:' + itemId : 'phase:' + (phase || '')
      let record = step.textStreams.get(key)
      const replace = Boolean(event.textComplete || event.textSnapshot)
      if (record && record.complete && !replace) return
      if (!record) {
        const part = { type: 'text', text: '' }
        if (phase) part.native = { phase }
        step.message.content.push(part)
        record = { part, complete: false }
        step.textStreams.set(key, record)
        turnTextParts.push(part)
      } else if (replace) {
        // Replacing still belongs to the same text part in this step.
      } else if (record.complete) {
        return
      }
      if (replace) record.part.text = text
      else record.part.text += text
      if (phase) record.part.native = { phase }
      if (phase === 'final_answer') rememberFinal(record.part, step.message.content)
      if (event.textComplete) record.complete = true
      return
    }
    if (type === 'reasoning.summary') {
      const raw = typeof event.text === 'string' ? event.text : typeof event.delta === 'string' ? event.delta : ''
      const fallback = !raw && event.detailsDeferred && event.status === undefined && typeof event.title === 'string' ? event.title : ''
      const value = raw || fallback
      const text = /^(?:"\s*"|'\s*'|\u201c\s*\u201d|\u2018\s*\u2019)$/.test(value.trim()) ? '' : value
      const replace = Boolean(event.textComplete || event.textSnapshot)
      const closed = event.textComplete || event.status === 'ok' || event.status === 'error'
      const key = event.itemId != null ? String(event.itemId) : ''
      const final = event.turnId ? turnFinals.get(event.turnId) : activeFinal
      const records = final?.reasoning ?? turnReasoning
      let record = key ? records.get(key) : step?.reasoningStreams.get('')
      if (!text.trim() && (!record || !text || replace)) {
        if (record && closed) {
          record.part.time.completed = time
          record.complete = true
        } else if (closed && !key && step) sealReasoningStreams(step, time)
        return
      }
      if (record && record.complete && !replace) return
      if (!record) {
        const part = { type: 'reasoning', text: '', time: { created: time } }
        record = { part, complete: false }
        if (final) {
          final.target.splice(final.target.indexOf(final.part), 0, part)
          part.time.completed = time
        } else {
          const targetStep = ensureStep(time)
          sealTextStreams(targetStep)
          targetStep.message.content.push(part)
          targetStep.reasoningStreams.set(key, record)
        }
        if (key) records.set(key, record)
      }
      if (replace) record.part.text = text
      else record.part.text += text
      if (closed) {
        record.part.time.completed = time
        record.complete = true
      }
      return
    }
    if (type === 'plan.updated') {
      const plan = planTool(event)
      if (!plan) return
      const target = (event.turnId && finishedSteps.get(event.turnId)) || step
      sealTextStreams(target)
      sealReasoningStreams(target, time)
      const message = target?.message || (activeTurnClosed
        ? data.findLast(message => message.type === 'assistant') : ensureStep(time).message)
      if (!message) return
      const content = message.content
      const tool = { type: 'tool', id: plan.id, name: plan.name,
        state: { status: 'completed', input: plan.input },
        time: { created: time, ran: time, completed: time } }
      const answer = content.findIndex(part => part.native?.phase === 'final_answer')
      content.splice(answer < 0 ? content.length : answer, 0, tool)
      return
    }
    if (type === 'tool.started') {
      const collab = collabActionOfEvent(event)
      const dispatch = dispatchActionOfEvent(event)
      if (collab === 'subagent_activity') {
        const agentThreadId = parseJsonObject(event.detail)?.agentThreadId
        if (typeof agentThreadId === 'string' && collabSpawnThreadIds.has(agentThreadId)) return
      }
      sealTextStreams(step)
      sealReasoningStreams(step, time)
      const targetStep = ensureStep(time)
      const existing = findTool(event, false)
      const titleName = stringValue(event.toolName) || stringValue(event.name) || stringValue(event.title) || 'CMC'
      const files = [...new Set([
        ...(Array.isArray(event.editPaths) ? event.editPaths : []),
        ...(Array.isArray(event.files) ? event.files : []),
      ].filter(value => typeof value === 'string' && value.trim()))]
      const inference = parseJsonObject(event.detail) ||
        (typeof event.command === 'string' && event.command ? { command: event.command } : files.length ? { filePath: files[0] } : undefined)
      const name = canonicalToolName(titleName, event.toolKind, inference)
      const input = normalizeToolInput(event, name, files)
      if (existing) {
        if (existing.completed) return
        existing.part.name = name
        if (collab) existing.collabAction = collab
        if (dispatch) existing.dispatchAction = dispatch
        Object.assign(existing.part.state.input, input)
        const metadata = initialToolMetadata(event)
        if (Object.keys(metadata).length) existing.part.state.metadata = { ...(existing.part.state.metadata || {}), ...metadata }
        return
      }
      const key = typeof event.itemId === 'string' && event.itemId
        ? event.itemId
        : typeof event.commandId === 'string' && event.commandId
          ? event.commandId
          : 'cmc-tool-' + (++toolOrdinal)
      const metadata = initialToolMetadata(event)
      const part = {
        type: 'tool', id: key, name,
        state: {
          status: 'running', input,
          ...(Object.keys(metadata).length ? { metadata } : {}),
        },
        time: { created: time, ran: time },
      }
      targetStep.message.content.push(part)
      const record = {
        key, part, message: targetStep.message, step: targetStep,
        output: '', completed: false, itemId: undefined, commandId: undefined, collabAction: collab,
        dispatchAction: dispatch,
      }
      recordAliases(record, event)
      tools.set(key, record)
      addRunning(record)
      if (collab === 'spawn_agent') {
        const receivers = parseJsonObject(event.detail)?.receiverThreadIds
        const clean = Array.isArray(receivers) ? receivers.filter(id => linkableId(id)) : []
        if (clean.length === 1) linkTaskChild(record, clean[0])
      }
      targetStep.lastAt = Math.max(targetStep.lastAt, time)
      return
    }
    if (type === 'tool.output') {
      sealTextStreams(step)
      sealReasoningStreams(step, time)
      const record = findTool(event)
      if (!record || record.completed) return
      const text = typeof event.text === 'string' ? event.text : typeof event.delta === 'string' ? event.delta : ''
      if (!text) return
      record.output += text
      record.part.state.content = [{ type: 'text', text: record.output }]
      return
    }
    if (type === 'tool.completed') {
      if (collabActionOfEvent(event) === 'subagent_activity') {
        const agentThreadId = parseJsonObject(event.detail)?.agentThreadId
        if (typeof agentThreadId === 'string' && collabSpawnThreadIds.has(agentThreadId)) return
      }
      const receiptCard = subagentReceiptEventOf(event)
      if (receiptCard) {
        const receiptKey = typeof event.itemId === 'string' && event.itemId ? event.itemId : undefined
        if (receiptCard.batch && receiptKey && tools.has(receiptKey)) return
        if (receiptCard.batch && dispatchedBatches.has(receiptCard.batchId)) return
        sealTextStreams(step)
        sealReasoningStreams(step, time)
        const receiptState = stringValue(objectValue(event.subagentReceipt)?.state) ||
          (event.status === 'ok' || event.status === 'completed' || event.status === 'success' ? 'completed'
            : event.status === 'cancelled' ? 'interrupted' : 'failed')
        const failed = receiptState === 'failed' || receiptState === 'error' || receiptState === 'errored'
        const detailText = typeof event.detail === 'string' ? event.detail : ''
        const receiptRound = linkableId(event.subagentReceipt?.roundId) || linkableId(/^轮次：([^\r\n]+)/m.exec(detailText)?.[1])
        const candidate = (receiptRound && taskByRound.get(receiptRound)) ||
          (receiptCard.childId && taskByChildId.get(receiptCard.childId)) ||
          (receiptCard.taskId && taskByTaskId.get(receiptCard.taskId))
        const previousRound = candidate?.part[taskLink]?.roundId
        const linked = receiptRound && previousRound && previousRound !== receiptRound ? null : candidate
        if (linked) {
          if (receiptCard.childId && !linked.part[taskLink]?.childId) linkTaskChild(linked, receiptCard.childId)
          if (receiptCard.taskId) {
            linked.part[taskLink] = { ...linked.part[taskLink], taskId: receiptCard.taskId, roundId: receiptRound || previousRound }
            taskByTaskId.set(receiptCard.taskId, linked)
          }
          linked.part.state.status = failed ? 'error' : 'completed'
          delete linked.part.state.error
          if (failed) linked.part.state.error = { message: detailText || '子代理执行失败' }
          if (detailText) linked.part.state.content = [{ type: 'text', text: detailText }]
          linked.part.time.completed = time
          linked.completed = true
          running.delete(linked.key)
          return
        }
        const targetStep = ensureStep(time)
        const description = stringValue(objectValue(event.messageSource)?.name) || stringValue(event.title) ||
          (receiptCard.batch ? '子代理批次' : '子代理')
        const part = {
          type: 'tool', id: receiptKey || 'cmc-subagent-' + (++toolOrdinal), name: receiptCard.batch ? 'cross_harness_batch' : 'task',
          state: {
            status: failed ? 'error' : 'completed', input: { description },
            ...(detailText ? { content: [{ type: 'text', text: detailText }] } : {}),
            ...(failed ? { error: { message: detailText || '子代理执行失败' } } : {}),
          },
          time: { created: time, ran: time, completed: time },
        }
        targetStep.message.content.push(part)
        const record = {
          key: part.id, part, message: targetStep.message, step: targetStep,
          output: '', completed: true, itemId: undefined, commandId: undefined,
        }
        if (receiptKey) {
          recordAliases(record, event)
          tools.set(receiptKey, record)
        }
        if (receiptCard.childId) linkTaskChild(record, receiptCard.childId)
        if (receiptCard.taskId) record.part[taskLink] = { ...record.part[taskLink], taskId: receiptCard.taskId, roundId: linkableId(receiptRound) }
        else if (receiptCard.batchId) record.part[taskLink] = { batchId: receiptCard.batchId }
        if (!receiptCard.batch && receiptRound) taskByRound.set(receiptRound, record)
        if (!receiptCard.batch && receiptCard.taskId) taskByTaskId.set(receiptCard.taskId, record)
        return
      }
      sealTextStreams(step)
      sealReasoningStreams(step, time)
      let record = findTool(event)
      if (!record) {
        const hasId = typeof event.itemId === 'string' && event.itemId || typeof event.commandId === 'string' && event.commandId
        if (!hasId) return
        const targetStep = ensureStep(time)
        const titleName = stringValue(event.toolName) || stringValue(event.name) || stringValue(event.title) || 'CMC'
        const files = [...new Set([
          ...(Array.isArray(event.files) ? event.files : []),
          ...(Array.isArray(event.editPaths) ? event.editPaths : []),
        ].filter(value => typeof value === 'string' && value.trim()))]
        const name = canonicalToolName(titleName, event.toolKind,
          typeof event.command === 'string' && event.command ? { command: event.command } : files.length ? { filePath: files[0] } : undefined)
        const input = normalizeToolInput({ ...event, detail: undefined }, name, files)
        const key = event.itemId || event.commandId
        const metadata = initialToolMetadata(event)
        const part = {
          type: 'tool', id: key, name,
          state: { status: 'running', input, ...(Object.keys(metadata).length ? { metadata } : {}) },
          time: { created: time, ran: time },
        }
        targetStep.message.content.push(part)
        record = {
          key, part, message: targetStep.message, step: targetStep,
          output: '', completed: false, itemId: undefined, commandId: undefined,
          collabAction: collabActionOfEvent(event), dispatchAction: dispatchActionOfEvent(event),
        }
        recordAliases(record, event)
        tools.set(key, record)
      }
      if (record.completed) return
      const ok = event.status === 'ok' || event.status === 'completed' || event.status === 'success'
      const detail = typeof event.detail === 'string' ? event.detail : event.detail == null ? '' : String(event.detail)
      const metadata = initialToolMetadata(event)
      if (Object.keys(metadata).length) record.part.state.metadata = { ...(record.part.state.metadata || {}), ...metadata }
      const summaryEntries = []
      if (Array.isArray(event.fileChanges) || typeof event.diff === 'string') {
        summaryEntries.push(...fileEntriesFromEvent(event))
      }
      if (summaryEntries.length) {
        mergeMetadataFiles(record, summaryEntries)
        for (const entry of summaryEntries) record.step.changedFiles.add(entry.file)
        applySnapshot(record.step)
      }
      const dispatch = record.dispatchAction || dispatchActionOfEvent(event)
      let displayDetail = detail
      if (record.collabAction === 'spawn_agent') {
        const parsedOut = parseJsonObject(detail)
        linkTaskChild(record, spawnChildId(parsedOut))
        displayDetail = collabResultText('spawn_agent', parsedOut) || detail
      } else if (record.collabAction) {
        displayDetail = collabResultText(record.collabAction, parseJsonObject(detail)) || detail
      } else if (dispatch === 'batch_start') {
        const receipt = receiptOfText(detail) || receiptOfText(record.output)
        if (typeof receipt?.batchId === 'string' && receipt.batchId && receipt.batchId.length <= 160) {
          dispatchedBatches.add(receipt.batchId)
          record.part[taskLink] = { batchId: receipt.batchId, members: receipt.tasks }
          displayDetail = `已派发 ${receipt.tasks.length} 个子代理`
        }
      } else if (dispatch === 'start') {
        const receipt = receiptOfText(detail) || receiptOfText(record.output)
        const text = startReceiptText(receipt)
        if (text) displayDetail = text
        const childId = dispatchChildId(receipt)
        linkTaskChild(record, childId)
        if (linkableId(receipt?.taskId)) {
          record.part[taskLink] = { childId, taskId: receipt.taskId, roundId: linkableId(receipt.roundId) }
          taskByTaskId.set(receipt.taskId, record)
          if (record.part[taskLink].roundId) taskByRound.set(record.part[taskLink].roundId, record)
        }
        if (!record.part[taskLink]) record.part.name = 'cross_harness_start'
        if (receipt && !record.part.state.input.description && stringValue(event.title))
          record.part.state.input.description = event.title
      }
      completeRecord(record, time, ok, displayDetail, event.status)
      return
    }
    if (type === 'file.changed') {
      const entries = fileEntriesFromEvent(event)
      if (!entries.length) return
      const hasExplicitId = typeof event.itemId === 'string' && event.itemId
      let record = findTool(event)
      if (!record && !hasExplicitId && step?.fileTool) record = step.fileTool
      if (!record) {
        const targetStep = ensureStep(time)
        const key = hasExplicitId || 'cmc-files-' + (++toolOrdinal)
        const titleName = stringValue(event.toolName) || 'apply_patch'
        const name = canonicalToolName(titleName, event.toolKind)
        const part = {
          type: 'tool', id: key, name,
          state: { status: 'completed', input: {} },
          time: { created: time, ran: time, completed: time },
        }
        targetStep.message.content.push(part)
        sealTextStreams(targetStep)
        sealReasoningStreams(targetStep, time)
        record = {
          key, part, message: targetStep.message, step: targetStep,
          output: '', completed: true, itemId: undefined, commandId: undefined,
        }
        if (hasExplicitId) {
          recordAliases(record, event)
          tools.set(key, record)
        } else {
          targetStep.fileTool = record
        }
      }
      const metadata = initialToolMetadata(event)
      if (Object.keys(metadata).length) record.part.state.metadata = { ...(record.part.state.metadata || {}), ...metadata }
      mergeMetadataFiles(record, entries)
      for (const entry of entries) record.step.changedFiles.add(entry.file)
      applySnapshot(record.step)
      return
    }
    if (type === 'diff.updated') {
      const diff = typeof event.diff === 'string' ? event.diff : ''
      const entries = fileEntriesFromEvent({ ...event, files: [], fileChanges: event.fileChanges })
      if (!diff.trim() && !entries.length) return
      // The persisted diff can arrive just after the terminal event. Keep it
      // with the work that produced it and before that turn's final answer.
      const targetStep = finishedSteps.get(event.turnId) ?? ensureStep(time)
      if (!targetStep.diffTool) {
        const key = 'cmc-diff-' + turnSequence + '-' + targetStep.sequence
        const part = {
          type: 'tool', id: key, name: 'apply_patch',
          state: { status: 'completed', input: {}, metadata: { files: entries } },
          time: { created: time, ran: time, completed: time },
        }
        const content = targetStep.message.content
        const answer = content.findIndex(item => item.native?.phase === 'final_answer')
        content.splice(answer < 0 ? content.length : answer, 0, part)
        sealTextStreams(targetStep)
        sealReasoningStreams(targetStep, time)
        const record = {
          key, part, message: targetStep.message, step: targetStep,
          output: '', completed: true, itemId: undefined, commandId: undefined,
          diffSnapshot: true,
        }
        targetStep.diffTool = record
      } else {
        const record = targetStep.diffTool
        record.part.state.metadata = { ...(record.part.state.metadata || {}) }
        if (entries.length) record.part.state.metadata.files = entries
        else delete record.part.state.metadata.files
        record.part.time.completed = time
        if (diff.trim() && !entries.length) record.part.state.content = [{ type: 'text', text: diff }]
        else delete record.part.state.content
      }
      if (!targetStep.diffTool.part.state.metadata.files?.length && diff.trim()) {
        const tool = targetStep.diffTool
        tool.part.state.content = [{ type: 'text', text: diff }]
      }
      targetStep.diffFiles = new Set(entries.map(entry => entry.file).filter(Boolean))
      applySnapshot(targetStep)
      return
    }
    if (type === 'error') {
      if (event.willRetry === true) return
      pendingError = {
        type: stringValue(event.title) || stringValue(event.type) || 'error',
        message: stringValue(event.message) || stringValue(event.detail) || stringValue(event.title) || 'CMC 执行失败',
      }
      return
    }
    if (type === 'turn.completed') {
      const eventTurnId = typeof event.turnId === 'string' ? event.turnId : undefined
      if (eventTurnId && finishedTurns.has(eventTurnId)) return
      if (!eventTurnId && activeTurnClosed && !step && !running.size && !pendingError) return
      const ok = SUCCESS_STATUSES.has(event.status)
      if (!ok) {
        const info = pendingError || {
          type: stringValue(event.status) || 'error',
          message: stringValue(event.message) || `CMC 任务结束于 ${event.status ?? 'error'}`,
        }
        if (!step) beginStep(time)
        applyTerminalError(time, info)
      } else {
        appendFinalText(time, event.text)
      }
      if (event.turnId) {
        if (activeFinal) turnFinals.set(event.turnId, activeFinal)
        if (step) finishedSteps.set(event.turnId, step)
        finishedTurns.add(event.turnId)
        if (finishedTurns.size > 4096) {
          const oldest = finishedTurns.values().next().value
          finishedTurns.delete(oldest)
          finishedSteps.delete(oldest)
          turnFinals.delete(oldest)
        }
      }
      failRunningTools(time, '未收到工具结果')
      closeStep(time)
      pendingError = null
      activeTurnId = eventTurnId ?? activeTurnId
      activeTurnClosed = true
      turnTextParts = []
      return
    }
  }

  for (const event of input) {
    if (!event || typeof event !== 'object') continue
    if (event.eventId) {
      if (seenEventIds.has(event.eventId)) continue
      seenEventIds.add(event.eventId)
      if (seenEventIds.size > 20000) seenEventIds.delete(seenEventIds.values().next().value)
    }
    const time = eventTime(event)
    applyEvent(event, time)
  }

  if (pendingError) {
    const time = clock
    if (!step) beginStep(time)
    applyTerminalError(time, pendingError)
    failRunningTools(time, '未收到工具结果')
    closeStep(time)
    pendingError = null
  }
  return { data }
}

function singleLineToolName(raw) {
  const first = String(raw || 'CMC').replace(/\s*[\r\n]+\s*/g, ' ').replace(/\s{2,}/g, ' ').trim()
  return (first || 'CMC').slice(0, 80)
}

export function toolEvents(emit) {
  const running = new Map()
  const outputs = new Map()
  const completedIds = new Set()
  let ordinal = 0

  const markCompleted = id => {
    completedIds.add(id)
    if (completedIds.size > 8192) completedIds.delete(completedIds.values().next().value)
  }

  const findRunning = event => {
    if (event.itemId && running.has(event.itemId)) return [event.itemId, running.get(event.itemId)]
    if (event.commandId && running.has(event.commandId)) return [event.commandId, running.get(event.commandId)]
    if (!event.itemId && !event.commandId && running.size) {
      const id = running.keys().next().value
      return [id, running.get(id)]
    }
    return []
  }

  return event => {
    if (!event || typeof event !== 'object') return
    if (event.type === 'plan.updated') {
      const tool = planTool(event)
      if (!tool || completedIds.has(tool.id)) return
      emit('called', tool)
      emit('success', { ...tool, result: '' })
      markCompleted(tool.id)
      return
    }
    if (event.type === 'tool.started') {
      const id = event.itemId || event.commandId || 'cmc-' + (++ordinal)
      if (running.has(id) || completedIds.has(id)) return
      const files = [...new Set([
        ...(Array.isArray(event.editPaths) ? event.editPaths : []),
        ...(Array.isArray(event.files) ? event.files : []),
      ].filter(value => typeof value === 'string' && value.trim()))]
      const dispatch = dispatchActionOfEvent(event)
      const spawn = collabActionOfEvent(event) === 'spawn_agent'
      const task = spawn || dispatch === 'start'
      const titleName = stringValue(event.toolName) || stringValue(event.name) || stringValue(event.title) || 'CMC'
      const inference = parseJsonObject(event.detail) ||
        (typeof event.command === 'string' && event.command ? { command: event.command } : files.length ? { filePath: files[0] } : undefined)
      const name = task ? 'task' : singleLineToolName(canonicalToolName(titleName, event.toolKind, inference))
      const tool = {
        id,
        name,
        ...(task && { dispatch, spawn }),
        input: normalizeToolInput(event, name, files),
      }
      running.set(id, tool)
      outputs.set(id, '')
      emit('called', tool)
      return
    }
    if (event.type === 'tool.output') {
      const found = findRunning(event)
      if (!found.length) return
      const [id] = found
      const text = typeof event.text === 'string' ? event.text : typeof event.delta === 'string' ? event.delta : ''
      if (text) {
        const previous = outputs.get(id) || ''
        if (previous.length < 32768) outputs.set(id, (previous + text).slice(0, 65536))
      }
      return
    }
    if (event.type === 'tool.completed' || event.type === 'turn.completed') {
      const completed = []
      if (event.type === 'turn.completed') {
        for (const [id, tool] of running) completed.push([id, tool])
      } else {
        const found = findRunning(event)
        if (found.length) completed.push(found)
      }
      for (const [id, tool] of completed) {
        const ok = event.status === 'ok' || event.status === 'completed' || event.status === 'success'
        const detail = typeof event.detail === 'string' && event.detail ? event.detail : outputs.get(id) || ''
        const receipt = tool.dispatch === 'start' ? receiptOfText(detail) : undefined
        const parsedSpawn = tool.spawn ? parseJsonObject(detail) : undefined
        const childId = tool.spawn ? spawnChildId(parsedSpawn) : dispatchChildId(receipt)
        const summary = tool.spawn ? collabResultText('spawn_agent', parsedSpawn) : startReceiptText(receipt)
        const result = (summary || detail || String(event.status ?? '')).slice(0, 4096)
        emit(ok ? 'success' : 'failed', { ...tool, result,
          ...(childId && { metadata: { sessionID: sessionId(childId) } }),
        })
        running.delete(id)
        outputs.delete(id)
        markCompleted(id)
      }
    }
  }
}
