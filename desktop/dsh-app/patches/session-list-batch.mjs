/**
 * Coalesce session-list mutation bursts into one rebuild per frame
 * (@deepseek-ai/dsh-api-session-controller ClientSessions.recordMutation).
 *
 * The adapter announces a whole page of summaries (initial load, harness
 * switch restore, delta fallback) as one added frame per session, plus
 * status/activity/remove frames. Each single-record mutation used to call
 * Notifier.markDirty(), which flushes in a microtask: rebuild the entire
 * list snapshot and re-render the sidebar tree once per record — quadratic
 * work that produced multi-second long tasks on a 200-row page.
 *
 * recordMutation now uses the Notifier's frame coalescing (markFrameDirty):
 * mutations keep applying immediately (summaries stay current for reads via
 * ensureFresh), but snapshot rebuild + subscriber notification happen at
 * most once per animation frame. Single records still publish within one
 * frame; per-session durable/stream paths are untouched.
 *
 * The same coalescing applies to SessionManager.projectionStore's
 * store.subscribeAny callback: every projection value change used to call
 * this.notifier.markDirty() for the manager list, scheduling a full list
 * snapshot rebuild + sidebar render per projection frame (82 calls on one
 * startup). That one call now uses markFrameDirty() too; the
 * handleBlank(false) reconciliation inside the same callback and every
 * other notification (per-session durable/stream paths, Session.handleBlank)
 * are unchanged. The sites carry separate markers so this patch stays
 * re-entrant on bundles already carrying only earlier sites.
 *
 * SessionManager.handleControlFrame's delta branch does the same per
 * frame: every sequenced projection frame applied its changes then called
 * this.notifier.markDirty() (94 full-list notifications in one startup /
 * harness switch). That call now uses markFrameDirty(); the baseline
 * branch (replaceControlBaseline), store.apply, and input handling are
 * unchanged.
 *
 * Ordinary history also opens/prepends too much at once: the initial open
 * and every scroll-up prepend share HISTORY_PAGE_OPTIONS (500/50/2), so
 * each prepend re-renders up to 500 messages. The window shrinks to
 * 48/16/1 (PAGE_MESSAGES 50 -> 16); hasMore derivation and anchor
 * restoration consume the returned entries, not these constants, and are
 * unchanged. JUMP_PAGE_OPTIONS used to spread HISTORY_PAGE_OPTIONS, which
 * would have shrunk jumps to the same window, so it is pinned to its own
 * 500/200/2. Both replacements are idempotent on the 0.3.0-rc.1 minified
 * bundle (original and already-patched forms); sources without these
 * constants (non-minified fixtures) are left untouched.
 */
import fs from 'node:fs'

const SESSION_CONTROLLER_MODULE = '@deepseek-ai/dsh-api-session-controller'

const line = (tabs, text) => '\t'.repeat(tabs) + text
const joinLines = (...lines) => lines.join('\n')

function replaceOnce(source, from, to, label) {
  const at = source.indexOf(from)
  if (at < 0) throw new Error(`DSH session list batch patch: anchor missing for ${label}`)
  if (source.indexOf(from, at + from.length) >= 0) throw new Error(`DSH session list batch patch: anchor not unique for ${label}`)
  return source.slice(0, at) + to + source.slice(at + from.length)
}

const RECORD_MUTATION_FROM = joinLines(
  line(4, 'this.summaries = applyMutation(this.summaries, mutation);'),
  line(4, 'this.notifier.markDirty();'),
)
const RECORD_MUTATION_TO = joinLines(
  line(4, 'this.summaries = applyMutation(this.summaries, mutation);'),
  line(4, '// cmc perf: one snapshot rebuild/render per frame for a mutation burst'),
  line(4, '// (page announce, delta batch) instead of one full rebuild per record.'),
  line(4, 'this.notifier.markFrameDirty();'),
)

// 0.3.0-rc.1 npm bundle: minified onto a few long lines (no spaces, no
// tabs). A `//` comment there would swallow the rest of the line, so the
// same marker is inserted as a block comment and the call stays compact.
const RECORD_MUTATION_MIN_FROM = 'this.summaries=applyMutation(this.summaries,mutation);this.notifier.markDirty()'
const RECORD_MUTATION_MIN_TO = 'this.summaries=applyMutation(this.summaries,mutation);/*cmc perf: one snapshot rebuild/render per frame for a mutation burst (page announce, delta batch) instead of one full rebuild per record*/this.notifier.markFrameDirty()'

function patchRecordMutation(source) {
  if (source.includes('cmc perf: one snapshot rebuild/render per frame')) return source
  if (source.includes(RECORD_MUTATION_FROM)) {
    return replaceOnce(source, RECORD_MUTATION_FROM, RECORD_MUTATION_TO, 'recordMutation frame coalescing')
  }
  return replaceOnce(source, RECORD_MUTATION_MIN_FROM, RECORD_MUTATION_MIN_TO, 'recordMutation frame coalescing')
}

const SUBSCRIBE_ANY_FROM = joinLines(
  line(5, 'store.subscribeAny(() => {'),
  line(6, 'if (projections.values().sessionListMetadata?.blank === false) this.sessions.get(sessionId)?.handleBlank(false);'),
  line(6, 'this.notifier.markDirty();'),
  line(5, '});'),
)
const SUBSCRIBE_ANY_TO = joinLines(
  line(5, 'store.subscribeAny(() => {'),
  line(6, 'if (projections.values().sessionListMetadata?.blank === false) this.sessions.get(sessionId)?.handleBlank(false);'),
  line(6, '// cmc perf: projection subscribeAny publishes once per frame, not per projection frame.'),
  line(6, 'this.notifier.markFrameDirty();'),
  line(5, '});'),
)

// 0.3.0-rc.1 npm bundle form of the same callback (no spaces, no tabs):
// block-comment marker for the same reason as RECORD_MUTATION_MIN_TO.
const SUBSCRIBE_ANY_MIN_FROM = 'store.subscribeAny(()=>{if(projections.values().sessionListMetadata?.blank===false)this.sessions.get(sessionId)?.handleBlank(false);this.notifier.markDirty()});'
const SUBSCRIBE_ANY_MIN_TO = 'store.subscribeAny(()=>{if(projections.values().sessionListMetadata?.blank===false)this.sessions.get(sessionId)?.handleBlank(false);/*cmc perf: projection subscribeAny publishes once per frame, not per projection frame*/this.notifier.markFrameDirty()});'

function patchProjectionSubscribeAny(source) {
  if (source.includes('cmc perf: projection subscribeAny')) return source
  if (source.includes(SUBSCRIBE_ANY_FROM)) {
    return replaceOnce(source, SUBSCRIBE_ANY_FROM, SUBSCRIBE_ANY_TO, 'projectionStore subscribeAny frame coalescing')
  }
  return replaceOnce(source, SUBSCRIBE_ANY_MIN_FROM, SUBSCRIBE_ANY_MIN_TO, 'projectionStore subscribeAny frame coalescing')
}

const CONTROL_DELTA_FROM = joinLines(
  line(4, 'const seq = SessionSeq(frame.seq);'),
  line(4, 'for (const change of frame.changes) store.apply(change.key, change.val, seq);'),
  line(4, 'this.notifier.markDirty();'),
)
const CONTROL_DELTA_TO = joinLines(
  line(4, 'const seq = SessionSeq(frame.seq);'),
  line(4, 'for (const change of frame.changes) store.apply(change.key, change.val, seq);'),
  line(4, '// cmc perf: handleControlFrame delta publishes once per frame, not per projection frame.'),
  line(4, 'this.notifier.markFrameDirty();'),
)

// 0.3.0-rc.1 npm bundle form of the same delta branch (no spaces, no tabs):
// block-comment marker for the same reason as RECORD_MUTATION_MIN_TO. The
// for-loop anchor scopes this to the delta branch only; the baseline
// branch's replaceControlBaseline markDirty is a separate function.
const CONTROL_DELTA_MIN_FROM = 'for(const change of frame.changes)store.apply(change.key,change.val,seq);this.notifier.markDirty()'
const CONTROL_DELTA_MIN_TO = 'for(const change of frame.changes)store.apply(change.key,change.val,seq);/*cmc perf: handleControlFrame delta publishes once per frame, not per projection frame*/this.notifier.markFrameDirty()'

function patchControlDelta(source) {
  if (source.includes('cmc perf: handleControlFrame delta')) return source
  if (source.includes(CONTROL_DELTA_FROM)) {
    return replaceOnce(source, CONTROL_DELTA_FROM, CONTROL_DELTA_TO, 'handleControlFrame delta frame coalescing')
  }
  return replaceOnce(source, CONTROL_DELTA_MIN_FROM, CONTROL_DELTA_MIN_TO, 'handleControlFrame delta frame coalescing')
}

// 0.3.0-rc.1 npm bundle form (no spaces). The spaced pair covers the
// non-minified form used by fixtures; a source carrying neither form of a
// pair is left as-is rather than failing the whole patch.
const HISTORY_WINDOW_MIN_FROM = 'const PAGE_MESSAGES=50;const HISTORY_PAGE_OPTIONS={maxMessages:500,turnWindow:{minMessages:50,minTurns:2}}'
const HISTORY_WINDOW_MIN_TO = 'const PAGE_MESSAGES=16;const HISTORY_PAGE_OPTIONS={maxMessages:48,turnWindow:{minMessages:16,minTurns:1}}'
const HISTORY_WINDOW_FROM = 'const PAGE_MESSAGES = 50;\nconst HISTORY_PAGE_OPTIONS = { maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } }'
const HISTORY_WINDOW_TO = 'const PAGE_MESSAGES = 16;\nconst HISTORY_PAGE_OPTIONS = { maxMessages: 48, turnWindow: { minMessages: 16, minTurns: 1 } }'
const JUMP_WINDOW_MIN_FROM = 'const JUMP_PAGE_OPTIONS={...HISTORY_PAGE_OPTIONS,turnWindow:{...HISTORY_PAGE_OPTIONS.turnWindow,minMessages:200}}'
const JUMP_WINDOW_MIN_TO = 'const JUMP_PAGE_OPTIONS={maxMessages:500,turnWindow:{minMessages:200,minTurns:2}}'
const JUMP_WINDOW_FROM = 'const JUMP_PAGE_OPTIONS = { ...HISTORY_PAGE_OPTIONS, turnWindow: { ...HISTORY_PAGE_OPTIONS.turnWindow, minMessages: 200 } }'
const JUMP_WINDOW_TO = 'const JUMP_PAGE_OPTIONS = { maxMessages: 500, turnWindow: { minMessages: 200, minTurns: 2 } }'

function replaceWindowPair(source, minFrom, minTo, from, to, label) {
  if (source.includes(minTo)) return source
  if (source.includes(minFrom)) return replaceOnce(source, minFrom, minTo, label)
  if (source.includes(to)) return source
  if (source.includes(from)) return replaceOnce(source, from, to, label)
  return source
}

function patchHistoryWindow(source) {
  const withHistory = replaceWindowPair(source, HISTORY_WINDOW_MIN_FROM, HISTORY_WINDOW_MIN_TO, HISTORY_WINDOW_FROM, HISTORY_WINDOW_TO, 'ordinary history window 500/50/2 -> 48/16/1')
  return replaceWindowPair(withHistory, JUMP_WINDOW_MIN_FROM, JUMP_WINDOW_MIN_TO, JUMP_WINDOW_FROM, JUMP_WINDOW_TO, 'jump history window pinned to 500/200/2')
}

function patchSessionController(source) {
  return patchHistoryWindow(patchControlDelta(patchProjectionSubscribeAny(patchRecordMutation(source))))
}

/**
 * Patch one copied DSH client bundle in place.
 *
 * @param module - scanPackages module record (`{ id, ... }`) or the module id string.
 * @param file - path of the copied `client.js` to rewrite.
 * @returns true when the file was changed, false when already patched or not the session-controller module.
 */
export function applySessionListBatchPatch(module, file) {
  const id = typeof module === 'string' ? module : module?.id ?? module?.name ?? ''
  if (id !== SESSION_CONTROLLER_MODULE) return false
  const source = fs.readFileSync(file, 'utf8')
  if (!source.includes('recordMutation(mutation)')) throw new Error('DSH session list batch patch: recordMutation anchor missing')
  const next = patchSessionController(source)
  if (next === source) return false
  fs.writeFileSync(file, next)
  return true
}

export default applySessionListBatchPatch
