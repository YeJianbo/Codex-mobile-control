import { createHash } from 'node:crypto'

export const sessionId = id => 'ses_cmc' + createHash('sha256').update(id).digest('hex').slice(0, 24)
export const runeRequestId = (sid, inboxID) => `r2-${sid.slice(7)}-${inboxID}`
export const runeAssistantId = inboxID => 'msg_cmc_reply_' + inboxID.slice(4)
export const persistedMessageId = Symbol('persistedMessageId')
export const taskLink = Symbol('taskLink')
export const historyMessageId = (sid, kind, identity) =>
  'msg_cmc_' + createHash('sha256').update(JSON.stringify([sid, kind, identity])).digest('hex').slice(0, 32)

export function runeInboxId(sid, requestId, legacy = false) {
  if (typeof requestId !== 'string') return undefined
  const prefix = runeRequestId(sid, '')
  const oldPrefix = `rune-${sid}-`
  const id = requestId.startsWith(prefix) ? requestId.slice(prefix.length)
    : legacy && requestId.startsWith(oldPrefix) ? requestId.slice(oldPrefix.length) : ''
  return /^msg_[\w-]{1,90}$/.test(id) ? id : undefined
}

export const harnesses = new Map([
  ['codex', 'Codex'], ['claude', 'Claude Code'], ['antigravity', 'Antigravity CLI'],
  ['agy-desktop', 'Antigravity Desktop'], ['grok', 'Grok Build'], ['deepseek', 'DeepSeek'],
  ['hermes', 'Hermes'], ['opencode', 'OpenCode'], ['zcode', 'ZCode'], ['pi', 'Pi'],
  ['commandcode', 'Command Code'], ['acp', 'ACP'],
])

export const antigravityVariants = new Map([['antigravity', 'CLI'], ['agy-desktop', 'Desktop']])

export function modelProviderName(harness) {
  return antigravityVariants.has(harness) ? 'Antigravity' : harnesses.get(harness) || harness
}

export function modelDisplayName(model, id) {
  const name = model.displayName || id
  const separator = ' · '
  const index = name.indexOf(separator)
  if (index < 0 || index + separator.length === name.length) return name
  const prefix = name.slice(0, index).toLowerCase()
  const labels = [model.harness, harnesses.get(model.harness), modelProviderName(model.harness)]
  return labels.some(label => label?.toLowerCase() === prefix) ? name.slice(index + separator.length) : name
}

export function modelHarness(model) {
  if (typeof model !== 'string' || !model.includes('::')) return undefined
  const prefix = model.split('::')[0]
  return harnesses.has(prefix) ? prefix : undefined
}

export function ownsModel(harness, model, bound = '') {
  if (!model) return false
  if (model.startsWith('antigravity::desktop/')) return harness === 'agy-desktop'
  if (harness === 'antigravity')
    return model.startsWith('antigravity::') && model.startsWith('antigravity::acp/') === bound.startsWith('antigravity::acp/')
  const prefix = model.split('::')[0]
  // A custom Codex relay also has a provider prefix, but is not another harness.
  return model.includes('::') && harnesses.has(prefix) ? prefix === harness : harness === 'codex'
}

export function ownsThread(harness, thread) {
  if (thread.harness) return thread.harness === harness
  const prefix = thread.id.split('-')[0]
  if (prefix === 'antigravity') return false
  return (harnesses.has(prefix) ? prefix : 'codex') === harness
}
