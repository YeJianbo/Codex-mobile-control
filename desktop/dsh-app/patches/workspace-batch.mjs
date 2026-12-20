/**
 * Coalesce workspace-store notification bursts into one publish per frame
 * (@deepseek-ai/dsh-api-workspace-controller invalidate).
 *
 * A harness switch (and the initial load) pushes one upsert frame per
 * workspace (~100) in a single burst. invalidate() scheduled the flush as a
 * microtask, so every frame notified subscribers and re-rendered the
 * sidebar tree once per workspace. Deferring the non-immediate flush to the
 * next animation frame (microtask fallback when rAF is unavailable) keeps
 * single updates within one frame while collapsing a burst into one
 * rebuild + notification. Immediate invalidations are unchanged, and
 * getSnapshot still rebuilds synchronously on read.
 */
import fs from 'node:fs'

const WORKSPACE_CONTROLLER_MODULE = '@deepseek-ai/dsh-api-workspace-controller'

const line = (tabs, text) => '\t'.repeat(tabs) + text
const joinLines = (...lines) => lines.join('\n')

function replaceOnce(source, from, to, label) {
  const at = source.indexOf(from)
  if (at < 0) throw new Error(`DSH workspace batch patch: anchor missing for ${label}`)
  if (source.indexOf(from, at + from.length) >= 0) throw new Error(`DSH workspace batch patch: anchor not unique for ${label}`)
  return source.slice(0, at) + to + source.slice(at + from.length)
}

const INVALIDATE_FROM = joinLines(
  line(4, 'queueMicrotask(() => {'),
  line(5, 'if (generation !== this.notificationGeneration) return;'),
  line(5, 'this.notificationScheduled = false;'),
  line(5, 'this.flush();'),
  line(4, '});'),
)
const INVALIDATE_TO = joinLines(
  line(4, '// cmc perf: publish a burst of workspace upserts once per frame,'),
  line(4, '// not once per microtask (one sidebar re-render per workspace).'),
  line(4, 'const publish = () => {'),
  line(5, 'if (generation !== this.notificationGeneration) return;'),
  line(5, 'this.notificationScheduled = false;'),
  line(5, 'this.flush();'),
  line(4, '};'),
  line(4, 'if (typeof globalThis.requestAnimationFrame === "function") globalThis.requestAnimationFrame(publish);'),
  line(4, 'else queueMicrotask(publish);'),
)

// 0.3.0-rc.1 npm bundle: minified onto a few long lines (no spaces, no
// tabs, backtick strings). A `//` comment there would swallow the rest of
// the line, so the same marker is inserted as a block comment and the
// publish closure stays compact, mirroring upstream's `===`function`` style.
const INVALIDATE_MIN_FROM = 'queueMicrotask(()=>{if(generation!==this.notificationGeneration)return;this.notificationScheduled=false;this.flush()})'
const INVALIDATE_MIN_TO = '/*cmc perf: publish a burst of workspace upserts once per frame, not once per microtask (one sidebar re-render per workspace)*/const publish=()=>{if(generation!==this.notificationGeneration)return;this.notificationScheduled=false;this.flush()};if(typeof globalThis.requestAnimationFrame===`function`)globalThis.requestAnimationFrame(publish);else queueMicrotask(publish);'

function patchWorkspaceController(source) {
  if (source.includes('cmc perf: publish a burst of workspace upserts')) return source
  if (source.includes(INVALIDATE_FROM)) {
    return replaceOnce(source, INVALIDATE_FROM, INVALIDATE_TO, 'invalidate frame coalescing')
  }
  return replaceOnce(source, INVALIDATE_MIN_FROM, INVALIDATE_MIN_TO, 'invalidate frame coalescing')
}

/**
 * Patch one copied DSH client bundle in place.
 *
 * @param module - scanPackages module record (`{ id, ... }`) or the module id string.
 * @param file - path of the copied `client.js` to rewrite.
 * @returns true when the file was changed, false when already patched or not the workspace-controller module.
 */
export function applyWorkspaceBatchPatch(module, file) {
  const id = typeof module === 'string' ? module : module?.id ?? module?.name ?? ''
  if (id !== WORKSPACE_CONTROLLER_MODULE) return false
  const source = fs.readFileSync(file, 'utf8')
  if (!source.includes('invalidate(immediate = false)') && !source.includes('invalidate(immediate=false)')) throw new Error('DSH workspace batch patch: invalidate anchor missing')
  const next = patchWorkspaceController(source)
  if (next === source) return false
  fs.writeFileSync(file, next)
  return true
}

export default applyWorkspaceBatchPatch
