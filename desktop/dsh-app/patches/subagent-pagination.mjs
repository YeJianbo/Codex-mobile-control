/**
 * "Load earlier" affordance for the subagent catalog menu
 * (@deepseek-ai__dsh-client-ui-subagent CatalogRows).
 *
 * The gateway adapter loads only the newest 5 finished subagents per
 * parent on open (active children ride the running scope separately), and
 * reports the real history cursor state back as `cmc:subagent-page`
 * {parentSessionId, hasMore, loaded}. This patch keeps that state per
 * parent in CatalogRows and renders the native small-button style at the
 * end of the parent's entry list while older finished pages remain;
 * clicking it dispatches `cmc:subagent-more`, which the adapter answers
 * with the next cursor page (appended to the same catalog projection).
 * Nested branches get the same affordance for their own parent id.
 *
 * 0.3.0-rc.1 minified bundle: the same state rides the compact
 * `const running=catalog.entries.some(...)` line in CatalogRows, and
 * the button is appended to the Fragment children right after the
 * entries map (`},entry.id)})]})}function isRunning`), reusing the
 * refresh-button class (SubagentCatalog_module_css_default.refresh
 * there, not the old SubagentHeaderLineage css variable). Locale
 * entries ride the backtick retry entries.
 */
import fs from 'node:fs'

const SUBAGENT_MODULE = '@deepseek-ai/dsh-client-ui-subagent'

const line = (tabs, text) => '\t'.repeat(tabs) + text
const joinLines = (...lines) => lines.join('\n')

function replaceOnce(source, from, to, label) {
  const at = source.indexOf(from)
  if (at < 0) throw new Error(`DSH subagent pagination patch: anchor missing for ${label}`)
  if (source.indexOf(from, at + from.length) >= 0) throw new Error(`DSH subagent pagination patch: anchor not unique for ${label}`)
  return source.slice(0, at) + to + source.slice(at + from.length)
}

const STATE_FROM = line(3, 'const running = catalog.entries.some((entry) => entry.activity === "running");')
const STATE_TO = joinLines(
  line(3, 'const running = catalog.entries.some((entry) => entry.activity === "running");'),
  line(3, 'const [subagentPages, setSubagentPages] = (0, react.useState)(() => { const cached = window.__cmcSubagentPages?.[parentSessionId]; return cached ? { [parentSessionId]: cached } : {}; });'),
  line(3, '(0, react.useEffect)(() => {'),
  line(4, 'const onSubagentPage = (event) => {'),
  line(5, 'const detail = event?.detail || {};'),
  line(5, 'const parentId = typeof detail.parentSessionId === "string" ? detail.parentSessionId : "";'),
  line(5, 'if (!parentId) return;'),
  line(5, 'setSubagentPages((pages) => ({ ...pages, [parentId]: { hasMore: detail.hasMore === true, loaded: detail.loaded || 0 } }));'),
  line(4, '};'),
  line(4, 'window.addEventListener("cmc:subagent-page", onSubagentPage);'),
  line(4, 'return () => { window.removeEventListener("cmc:subagent-page", onSubagentPage); };'),
  line(3, '}, []);'),
  line(3, 'const subagentHasMore = subagentPages[parentSessionId]?.hasMore === true;'),
)

const TAIL_FROM = joinLines(
  line(5, '}, entry.id);'),
  line(4, '})'),
  line(3, '] });'),
)
const TAIL_TO = joinLines(
  line(5, '}, entry.id);'),
  line(4, '}), subagentHasMore && (0, react_jsx_runtime.jsx)("button", {'),
  line(5, 'type: "button",'),
  line(5, 'className: SubagentHeaderLineage_module_css_default.refresh,'),
  line(5, '"data-subagent-load-earlier": true,'),
  line(5, 'onClick: (event) => { event.preventDefault(); event.stopPropagation(); window.dispatchEvent(new CustomEvent("cmc:subagent-more", { detail: { parentSessionId } })); },'),
  line(5, 'children: t("catalog.loadEarlier")'),
  line(4, '})'),
  line(3, '] });'),
)

// 0.3.0-rc.1 minified anchors (backtick strings, no spaces/tabs).
const STATE_MIN_FROM = 'const running=catalog.entries.some(entry=>entry.activity===`running`);'
const STATE_MIN_TO = 'const running=catalog.entries.some(entry=>entry.activity===`running`);const[subagentPages,setSubagentPages]=(0,react.useState)(()=>{const cached=window.__cmcSubagentPages?.[parentSessionId];return cached?{[parentSessionId]:cached}:{}});(0,react.useEffect)(()=>{const onSubagentPage=event=>{const detail=event?.detail||{};const parentId=typeof detail.parentSessionId===`string`?detail.parentSessionId:``;if(!parentId)return;setSubagentPages(pages=>({...pages,[parentId]:{hasMore:detail.hasMore===true,loaded:detail.loaded||0}}))};window.addEventListener(`cmc:subagent-page`,onSubagentPage);return()=>{window.removeEventListener(`cmc:subagent-page`,onSubagentPage)}},[]);const subagentHasMore=subagentPages[parentSessionId]?.hasMore===true;'
const TAIL_MIN_FROM = '},entry.id)})]})}function isRunning'
const TAIL_MIN_TO = '},entry.id)}),subagentHasMore&&(0,react_jsx_runtime.jsx)(`button`,{type:`button`,className:SubagentCatalog_module_css_default.refresh,"data-subagent-load-earlier":true,onClick:event=>{event.preventDefault();event.stopPropagation();window.dispatchEvent(new CustomEvent(`cmc:subagent-more`,{detail:{parentSessionId}}))},children:t(`catalog.loadEarlier`)})]})}function isRunning'

const MIN_LOCALES = [
  ['"retry":`重试`,', '"catalog.loadEarlier":`加载更早的子智能体`,'],
  ['"retry":`Retry`,', '"catalog.loadEarlier":`Load earlier subagents`,'],
  ['"retry":`再試行`,', '"catalog.loadEarlier":`より古いサブエージェントを読み込む`,'],
  ['"retry":`Reintentar`,', '"catalog.loadEarlier":`Cargar subagentes anteriores`,'],
  ['"retry":`Réessayer`,', '"catalog.loadEarlier":`Charger les sous-agents plus anciens`,'],
  ['"retry":`Erneut versuchen`,', '"catalog.loadEarlier":`Ältere Subagenten laden`,'],
  ['"retry":`Повторить`,', '"catalog.loadEarlier":`Загрузить более ранних субагентов`,'],
  ['"retry":`Tentar novamente`,', '"catalog.loadEarlier":`Carregar subagentes mais antigos`,'],
]

function patchLocalesMin(source) {
  let next = source
  const present = next.split('"catalog.loadEarlier":').length - 1
  if (present === MIN_LOCALES.length) return next
  if (present !== 0) throw new Error(`DSH subagent pagination patch: partially applied locale entries (${present}/${MIN_LOCALES.length})`)
  for (const [from, to] of MIN_LOCALES) {
    next = replaceOnce(next, from, `${from}${to}`, 'catalog.loadEarlier locale entry')
  }
  return next
}

function patchSubagentMin(source) {
  let next = source
  next = replaceOnce(next, STATE_MIN_FROM, STATE_MIN_TO, 'per-parent subagent page state in CatalogRows')
  next = replaceOnce(next, TAIL_MIN_FROM, TAIL_MIN_TO, 'load-earlier button at end of catalog level')
  next = patchLocalesMin(next)
  return next
}

// One entry per locale dictionary, keyed by that dictionary's retry label.
const LOCALES = [
  ['"retry": "重试",', '"catalog.loadEarlier": "加载更早的子智能体",'],
  ['"retry": "Retry",', '"catalog.loadEarlier": "Load earlier subagents",'],
  ['"retry": "再試行",', '"catalog.loadEarlier": "より古いサブエージェントを読み込む",'],
  ['"retry": "Reintentar",', '"catalog.loadEarlier": "Cargar subagentes anteriores",'],
  ['"retry": "Réessayer",', '"catalog.loadEarlier": "Charger les sous-agents plus anciens",'],
  ['"retry": "Erneut versuchen",', '"catalog.loadEarlier": "Ältere Subagenten laden",'],
  ['"retry": "Повторить",', '"catalog.loadEarlier": "Загрузить более ранних субагентов",'],
  ['"retry": "Tentar novamente",', '"catalog.loadEarlier": "Carregar subagentes mais antigos",'],
]

function patchLocales(source) {
  let next = source
  const present = next.split('"catalog.loadEarlier":').length - 1
  if (present === LOCALES.length) return next
  if (present !== 0) throw new Error(`DSH subagent pagination patch: partially applied locale entries (${present}/${LOCALES.length})`)
  for (const [from, to] of LOCALES) {
    next = replaceOnce(next, from, `${from}\n${line(3, to)}`, 'catalog.loadEarlier locale entry')
  }
  return next
}

function patchSubagent(source) {
  if (source.includes('data-subagent-load-earlier')) return source
  if (source.includes(STATE_MIN_FROM)) return patchSubagentMin(source)
  let next = source
  next = replaceOnce(next, STATE_FROM, STATE_TO, 'per-parent subagent page state in CatalogRows')
  next = replaceOnce(next, TAIL_FROM, TAIL_TO, 'load-earlier button at end of catalog level')
  next = patchLocales(next)
  return next
}

/**
 * Patch one copied DSH client bundle in place.
 *
 * @param module - scanPackages module record (`{ id, ... }`) or the module id string.
 * @param file - path of the copied `client.js` to rewrite.
 * @returns true when the file was changed, false when already patched or not the subagent module.
 */
export function applySubagentPaginationPatch(module, file) {
  const id = typeof module === 'string' ? module : module?.id ?? module?.name ?? ''
  if (id !== SUBAGENT_MODULE) return false
  const source = fs.readFileSync(file, 'utf8')
  if (!source.includes('function CatalogRows(')) throw new Error('DSH subagent pagination patch: CatalogRows anchor missing')
  const next = patchSubagent(source)
  if (next === source) return false
  fs.writeFileSync(file, next)
  return true
}

export default applySubagentPaginationPatch
