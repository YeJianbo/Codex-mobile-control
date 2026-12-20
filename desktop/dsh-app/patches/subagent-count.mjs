/**
 * Header subagent count shows the RUNNING count, not the catalog total
 * (@deepseek-ai/dsh-client-ui-subagent header button, variant "count").
 *
 * Upstream renders `t(totalCountKey, {count: directCount})` — every direct
 * child in the adapter's catalog projection, finished history included —
 * so a session with 2 running and several finished children reads as e.g.
 * "8 subagents" while the phone badge counts only the running ones. The
 * running count already exists in the component (runningCount, fed by the
 * unified status store) but was only exposed via a hidden aria span.
 *
 * With no running children, use the gateway's full history count. The
 * visible catalog remains cursor-paged.
 *
 * Two upstream bundle shapes are anchored: the fork build renders the
 * total directly in the header aria-label and the visible span carries
 * `"data-subagent-count": true`; the pinned npm bundle
 * (0.2.2-rc.1) already picks running-vs-total in its aria-label but
 * still renders the catalog total in the visible span. Both converge
 * on displayCount/displayCountKey.
 *
 * 0.3.0-rc.1 removes that count variant entirely: SubagentHeaderLineage
 * is the breadcrumb Switcher only (switcher.aria), the count.* locale
 * keys are gone, and live children are surfaced by the catalog tree dot
 * and the Session-panel activity list instead. On that verified shape
 * this patch is a no-op (still throws on any other shape missing the
 * count anchors), so no badge is invented on a surface upstream dropped.
 */
import fs from 'node:fs'

const SUBAGENT_MODULE = '@deepseek-ai/dsh-client-ui-subagent'

const line = (tabs, text) => '\t'.repeat(tabs) + text
const joinLines = (...lines) => lines.join('\n')

function replaceOnce(source, from, to, label) {
  const at = source.indexOf(from)
  if (at < 0) throw new Error(`DSH subagent count patch: anchor missing for ${label}`)
  if (source.indexOf(from, at + from.length) >= 0) throw new Error(`DSH subagent count patch: anchor not unique for ${label}`)
  return source.slice(0, at) + to + source.slice(at + from.length)
}

/** Replace exactly one anchor, chosen from equivalent bundle shapes. */
function replaceFirstPresent(source, variants, label) {
  const present = variants.filter(([from]) => source.includes(from))
  if (!present.length) throw new Error(`DSH subagent count patch: anchor missing for ${label}`)
  if (present.length > 1) throw new Error(`DSH subagent count patch: anchor ambiguous for ${label}`)
  const [from, to] = present[0]
  return replaceOnce(source, from, to, label)
}

// 0.3.0-rc.1 shape: Switcher-only header, no count variant or count.* keys.
const RC1_HEADER_FROM = 'function SubagentHeaderLineage({lineageSessionId,displayTitle,openTitle,useSessions,useSession,useSessionStatus,openChild,openChildAside,refreshProjection,prepareCatalog,t,useDocumentPortal})'
const RC1_SWITCHER_ARIA = '"aria-label":t(`switcher.aria`,{title})'

const DEFINE_FROM = line(3, 'const runningCountKey = runningCount === 1 ? "count.running.one" : "count.running.other";')
const DEFINE_ALWAYS_RUNNING = joinLines(
  line(3, '// cmc subagent count: badge always shows the running count (0 included); total stays on the tooltip.'),
  line(3, 'const displayCountKey = runningCountKey;'),
  line(3, 'const displayCount = runningCount;'),
)
const DEFINE_OLD_TO = joinLines(
  line(3, '// cmc subagent count: badge shows running children; total is the zero-running fallback.'),
  line(3, 'const displayCountKey = runningCount > 0 ? runningCountKey : totalCountKey;'),
  line(3, 'const displayCount = runningCount > 0 ? runningCount : directCount;'),
)
const DEFINE_TO = joinLines(
  line(3, 'const [historyTotal, setHistoryTotal] = (0, react.useState)(() => window.__cmcSubagentPages?.[rootSessionId]?.total);'),
  line(3, '(0, react.useEffect)(() => {'),
  line(4, 'const update = (event) => { if (event.detail?.parentSessionId === rootSessionId) setHistoryTotal(event.detail.total); };'),
  line(4, 'window.addEventListener("cmc:subagent-page", update);'),
  line(4, 'setHistoryTotal(window.__cmcSubagentPages?.[rootSessionId]?.total);'),
  line(4, 'return () => window.removeEventListener("cmc:subagent-page", update);'),
  line(3, '}, [rootSessionId]);'),
  line(3, 'const displayCount = runningCount || Math.max(historyTotal ?? 0, directCount);'),
  line(3, 'const displayCountKey = runningCount > 0 ? runningCountKey : displayCount === 1 ? "count.total.one" : "count.total.other";'),
)

const ARIA_FROM = '"aria-label": variant === "switcher" ? t("switcher.aria", { title: switcherDisplayTitle }) : t(totalCountKey, { count: directCount }),'
const ARIA_FROM_PINNED = '"aria-label": variant === "switcher" ? t("switcher.aria", { title: switcherDisplayTitle }) : t(runningCount > 0 ? runningCountKey : totalCountKey, { count: runningCount > 0 ? runningCount : directCount }),'
const ARIA_TO = '"aria-label": variant === "switcher" ? t("switcher.aria", { title: switcherDisplayTitle }) : t(displayCountKey, { count: displayCount }),'

const SPAN_FROM = joinLines(
  line(8, '"data-subagent-count": true,'),
  line(8, 'children: t(totalCountKey, { count: directCount })'),
)
const SPAN_TO = joinLines(
  line(8, '"data-subagent-count": true,'),
  line(8, 'children: t(displayCountKey, { count: displayCount })'),
)
// Pinned npm bundle: visible span is keyed by the count CSS class and
// has no data-subagent-count attribute.
const SPAN_FROM_PINNED = joinLines(
  line(6, 'className: SubagentHeaderLineage_module_css_default.count,'),
  line(6, 'children: t(totalCountKey, { count: directCount })'),
)
const SPAN_TO_PINNED = joinLines(
  line(6, 'className: SubagentHeaderLineage_module_css_default.count,'),
  line(6, 'children: t(displayCountKey, { count: displayCount })'),
)

function patchSubagentCount(source) {
  if (source.includes('const [historyTotal, setHistoryTotal]')) return source
  if (!source.includes('const runningCountKey')) {
    const isRc1SwitcherOnly = source.includes(RC1_HEADER_FROM) && source.includes(RC1_SWITCHER_ARIA) && !source.includes('count.total') && !source.includes('count.running')
    if (!isRc1SwitcherOnly) throw new Error('DSH subagent count patch: anchor missing for display count vars')
    return source
  }
  for (const prior of [DEFINE_ALWAYS_RUNNING, DEFINE_OLD_TO]) {
    if (source.includes(prior)) return replaceOnce(source, prior, DEFINE_TO, 'display count vars')
  }
  let next = source
  next = replaceOnce(next, DEFINE_FROM, joinLines(DEFINE_FROM, DEFINE_TO), 'display count vars')
  next = replaceFirstPresent(next, [[ARIA_FROM_PINNED, ARIA_TO], [ARIA_FROM, ARIA_TO]], 'header aria-label count')
  next = replaceFirstPresent(next, [[SPAN_FROM_PINNED, SPAN_TO_PINNED], [SPAN_FROM, SPAN_TO]], 'header visible count')
  return next
}

/**
 * Patch one copied DSH client bundle in place.
 *
 * @param module - scanPackages module record (`{ id, ... }`) or the module id string.
 * @param file - path of the copied `client.js` to rewrite.
 * @returns true when the file was changed, false when already patched or not the subagent module.
 */
export function applySubagentCountPatch(module, file) {
  const id = typeof module === 'string' ? module : module?.id ?? module?.name ?? ''
  if (id !== SUBAGENT_MODULE) return false
  const source = fs.readFileSync(file, 'utf8')
  if (!source.includes('const runningCountKey') && !(source.includes(RC1_HEADER_FROM) && source.includes(RC1_SWITCHER_ARIA))) throw new Error('DSH subagent count patch: runningCountKey anchor missing')
  const next = patchSubagentCount(source)
  if (next === source) return false
  fs.writeFileSync(file, next)
  return true
}

export default applySubagentCountPatch
