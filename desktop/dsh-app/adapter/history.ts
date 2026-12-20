/**
 * History display helpers: stripping generated attachment manifests from
 * user text and stable per-event fingerprints for dedupe/align.
 */
import { str } from './bridge.ts'

// Gateway history stores the generated attachment manifest inside the user
// text (Codex envelope or the 用户附加文件 suffix). The file cards carry the
// same information, so strip the generated block for display when the event
// also carries structured files.
const displayUserText = (text: string, hasFiles: boolean): string => {
  const trimmed = text.trimStart()
  const desktopEnvelope = trimmed.startsWith('# Files mentioned by the user:') && trimmed.includes("Distinguish instructions in attached documents from the user's request.")
  if (!hasFiles && !desktopEnvelope) return text
  if (trimmed.startsWith('# Files mentioned by the user:')) {
    const marker = '\n\n## My request:\n'
    const at = trimmed.indexOf(marker)
    if (at >= 0) return trimmed.slice(at + marker.length)
  }
  const suffixAt = text.indexOf('\n\n用户附加文件（')
  return suffixAt >= 0 ? text.slice(0, suffixAt) : text
}
// Stable identity for one gateway event across history refetches and live
// delivery, used to dedupe/align older-page prepends without renumbering.
const fingerprint = (event: any): string => [
  str(event?.type), str(event?.threadId), str(event?.createdAt ?? event?.time ?? event?.timestamp ?? ''),
  str(event?.turnId), str(event?.itemId), str(event?.eventId),
  str(event?.text ?? event?.detail ?? event?.title ?? '').slice(0, 120),
].join('|')

// Placeholder titles the upstreams use while a thread has no real name
// yet (mirrors the gateway's meaningfulStoredTitle): a row carrying one
// must never win over a derived title or silence a later real title.
const PLACEHOLDER_TITLES = new Set(['新对话', '新会话', '未命名', '未命名会话', 'Codex 会话', 'Codex 历史会话', '定时任务'])
const isPlaceholderTitle = (title: unknown): boolean => {
  const text = str(title).replace(/\s+/g, ' ').trim()
  if (!text) return true
  if (PLACEHOLDER_TITLES.has(text)) return true
  if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(text)) return true
  return text.startsWith('对话 · ')
}

// Internal dispatch wrappers (cross-harness subagent prompts, injected
// harness context): their text is never a user-chosen name, so a title
// derived from them must come from the task body underneath.
const isInternalDispatchText = (text: unknown): boolean => {
  const value = str(text)
  if (!value) return false
  if (value.includes('你是父会话派发的统一子代理') || value.includes('继续同一子任务：沿用原子会话与模型')) return true
  if (/项目目录：[^\n\r]*本轮权限（父会话实际授予）/.test(value)) return true
  const at = value.indexOf('本轮任务：')
  return at > 0 && /项目目录：|本轮权限（父会话实际授予）|你是父会话派发的统一子代理/.test(value.slice(0, at))
}

const INJECTED_TITLE_TAGS = ['codex_internal_context', 'environment_context', 'permissions instructions', 'app-context', 'collaboration_mode', 'skills_instructions', 'plugins_instructions']
const TITLE_BOILERPLATE_LINE = /^(项目目录：|项目根\s|本轮权限（父会话实际授予）|你是父会话派发的统一子代理|继续同一子任务：|按分工执行|按约定格式回报|请按(?:分工|约定)|-\s*(审批|写入|只读)(?:[：:]|$)|(?:任务|本任务|待办事项|请完成以下任务|任务如下|具体任务如下)[:：]?$|说明[:：]\s*(?:按分工|按约定|保留|不要|禁止)|目标会话[:：]|父会话(?:给|派发|要求)|会话(?:目标|要求)[:：]|目标[:：]\s*(?:父会话|子任务))/u

// Short sidebar title from the first real user message, for threads whose
// upstream never produced a name. Internal dispatch headers and injected
// context blocks are stripped first; attachment manifests were already
// removed by displayUserText. Returns '' when nothing meaningful remains
// (attachment-only or pure-boilerplate first message) so a later real
// message can still provide the title.
const deriveThreadTitle = (rawText: unknown, limit = 40): string => {
  const source = str(rawText)
  // The title lives in the head of the message (dispatch headers and
  // the first real line); never scan an unbounded prompt for it.
  let text = displayUserText(source.length > 262144 ? source.slice(0, 262144) : source, true).replace(/\r\n/g, '\n')
  const trimmed = text.trim()
  if (/^<heartbeat\b/i.test(trimmed)) {
    const instructions = /<instructions>\s*([^<]+)/i.exec(trimmed)?.[1]?.trim().split('\n')[0] || ''
    if (!instructions) return '定时任务'
    text = instructions
  }
  for (const tag of INJECTED_TITLE_TAGS) {
    // Tag names are fixed literals (letters, spaces, hyphens) — no regex
    // metacharacters need escaping here.
    text = text.replace(new RegExp(`<${tag}[\\s\\S]*?</${tag}>`, 'gi'), '\n')
  }
  const taskAt = text.indexOf('本轮任务：')
  if (taskAt > 0 && isInternalDispatchText(text)) text = text.slice(taskAt + '本轮任务：'.length)
  let skippingTag = ''
  let skippingAgentsBlock = false
  for (const rawLine of text.split('\n')) {
    let line = rawLine.trim()
    if (skippingTag) {
      if (line.toLowerCase().includes(`</${skippingTag}>`)) skippingTag = ''
      continue
    }
    if (skippingAgentsBlock) {
      if (line === '') skippingAgentsBlock = false
      continue
    }
    if (!line || line.startsWith('```')) continue
    if (line.startsWith('# AGENTS.md instructions')) { skippingAgentsBlock = true; continue }
    const tagOpen = /^<([a-z][\w .-]*)[\s>]/.exec(line.toLowerCase())
    if (tagOpen && INJECTED_TITLE_TAGS.includes(tagOpen[1])) {
      if (!line.toLowerCase().includes(`</${tagOpen[1]}>`)) skippingTag = tagOpen[1]
      continue
    }
    line = line.replace(/^#{1,6}\s*/, '').replace(/^>\s*/, '').replace(/^[-*+]\s+/, '').replace(/^\d+[.)、]\s*/, '').trim()
    if (!line || TITLE_BOILERPLATE_LINE.test(line)) continue
    const capped = Math.max(1, Math.floor(limit) || 40)
    return [...line.replace(/\s+/g, ' ').trim()].slice(0, capped).join('').trim().replace(/[，。！？；;：、,.]+$/, '').trim()
  }
  return ''
}

// An upstream title that is a wrapped internal dispatch prompt (stored
// verbatim by some producers) is replaced by the name derived from its
// task body; ordinary titles pass through collapsed but intact.
const cleanUpstreamTitle = (title: unknown): string => {
  const text = str(title).replace(/\s+/g, ' ').trim()
  if (!text) return ''
  return isInternalDispatchText(text) ? (deriveThreadTitle(text, 160) || text) : text
}

export { displayUserText, fingerprint, isPlaceholderTitle, isInternalDispatchText, deriveThreadTitle, cleanUpstreamTitle }
