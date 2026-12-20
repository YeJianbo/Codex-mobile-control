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

function canonicalToolName(rawName, toolKind, parsedInput) {
  const raw = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : ''
  const lower = raw.toLowerCase()
  const tail = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : lower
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
  return raw || 'CMC'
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
  } else if (detail) {
    input = name === 'bash' ? { command: detail } : { detail: detail.slice(0, 4096) }
  } else {
    input = {}
  }

  const command = stringValue(event.command)
  if (command && !input.command) input.command = command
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
  const rawText = typeof event.text === 'string' ? event.text : typeof event.content === 'string' ? event.content : ''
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

export function transcript(events) {
  const input = Array.isArray(events) ? events : []
  const data = []
  const seenEventIds = new Set()
  const seenUserRequests = new Set()
  const finishedTurns = new Set()
  const tools = new Map()
  const running = new Map()
  let sequence = 0
  let stepSequence = 0
  let toolOrdinal = 0
  let turnSequence = 0
  let clock = 0
  let step = null
  let pendingError = null
  let activeTurnId
  let activeTurnClosed = false
  let turnTextParts = []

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

  const appendFinalText = (time, fullText) => {
    const finalText = typeof fullText === 'string' ? fullText : ''
    if (!finalText.trim()) return
    const trimmedFinal = finalText.trim()
    const existing = turnTextParts.filter(part => typeof part.text === 'string' && part.text.trim())
    if (existing.some(part => {
      const value = part.text.trim()
      return value === trimmedFinal || value.endsWith('\n' + trimmedFinal) || value.endsWith(trimmedFinal)
    })) return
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
      const requestId = typeof event.requestId === 'string' ? event.requestId : undefined
      if (requestId) {
        if (seenUserRequests.has(requestId)) return
        seenUserRequests.add(requestId)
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
      }
      sealTextStreams(step)
      sealReasoningStreams(step, time)
      closeStep(time)
      const message = buildUserMessage(event, time, nextMessageId)
      if (!message) return
      data.push(message)
      step = null
      return
    }
    if (type === 'turn.started') {
      if (pendingError || (activeTurnId && !activeTurnClosed)) finishTurnBoundary(time)
      else {
        failRunningTools(time, '未收到工具结果')
        closeStep(time)
      }
      turnSequence++
      activeTurnId = typeof event.turnId === 'string' ? event.turnId : undefined
      activeTurnClosed = false
      turnTextParts = []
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
      const key = itemId + '\0' + (phase || '')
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
      if (event.textComplete) record.complete = true
      return
    }
    if (type === 'reasoning.summary') {
      if (!step) ensureStep(time)
      else step.lastAt = Math.max(step.lastAt, time)
      sealTextStreams(step)
      const raw = typeof event.text === 'string' ? event.text : typeof event.delta === 'string' ? event.delta : ''
      const fallback = !raw && event.detailsDeferred && event.status === undefined && typeof event.title === 'string' ? event.title : ''
      const text = raw || fallback
      const replace = Boolean(event.textComplete || event.textSnapshot)
      const closed = event.textComplete || event.status === 'ok' || event.status === 'error'
      const key = event.itemId != null ? String(event.itemId) : ''
      if (!text && !closed) return
      let record = step.reasoningStreams.get(key)
      if (!text) {
        if (record && closed) {
          record.part.time.completed = time
          record.complete = true
        } else if (closed && !key) {
          for (const item of step.reasoningStreams.values()) {
            item.part.time.completed = time
            item.complete = true
          }
        }
        return
      }
      if (record && record.complete && !replace) return
      if (!record) {
        const part = { type: 'reasoning', text: '', time: { created: time } }
        step.message.content.push(part)
        record = { part, complete: false }
        step.reasoningStreams.set(key, record)
      }
      if (replace) record.part.text = text
      else record.part.text += text
      if (closed) {
        record.part.time.completed = time
        record.complete = true
      }
      return
    }
    if (type === 'tool.started') {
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
        output: '', completed: false, itemId: undefined, commandId: undefined,
      }
      recordAliases(record, event)
      tools.set(key, record)
      addRunning(record)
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
      completeRecord(record, time, ok, detail, event.status)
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
      const targetStep = ensureStep(time)
      if (!targetStep.diffTool) {
        const key = 'cmc-diff-' + turnSequence + '-' + targetStep.sequence
        const part = {
          type: 'tool', id: key, name: 'apply_patch',
          state: { status: 'completed', input: {}, metadata: { files: entries } },
          time: { created: time, ran: time, completed: time },
        }
        targetStep.message.content.push(part)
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
        finishedTurns.add(event.turnId)
        if (finishedTurns.size > 4096) finishedTurns.delete(finishedTurns.values().next().value)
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
    if (event.type === 'tool.started') {
      const id = event.itemId || event.commandId || 'cmc-' + (++ordinal)
      if (running.has(id) || completedIds.has(id)) return
      const files = Array.isArray(event.editPaths) ? event.editPaths : Array.isArray(event.files) ? event.files : undefined
      const tool = {
        id,
        name: event.title || event.toolName || 'CMC',
        input: {
          ...(typeof event.detail === 'string' && event.detail ? { detail: event.detail.slice(0, 2048) } : {}),
          ...(files?.length ? { files } : {}),
          ...(typeof event.command === 'string' && event.command ? { command: event.command } : {}),
        },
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
        const ok = event.status === 'ok' || event.status === 'completed'
        const detail = typeof event.detail === 'string' && event.detail ? event.detail : outputs.get(id) || ''
        const result = (detail || String(event.status ?? '')).slice(0, 4096)
        emit(ok ? 'success' : 'failed', { ...tool, result })
        running.delete(id)
        outputs.delete(id)
        markCompleted(id)
      }
    }
  }
}
