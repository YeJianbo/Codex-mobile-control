/**
 * Header subagent catalog rows show the child's actual harness, model
 * and thinking effort (@deepseek-ai/dsh-client-ui-subagent).
 *
 * The gateway adapter now reports per-entry display meta learned from
 * the child's own reported actuals first (opened-child settings), then
 * the server-projected row meta (actual model server-side, else the
 * known delegation scheduling model/effort), then native collab spawn
 * scheduling values carried by the spawn/activity items. Unknown fields
 * stay absent — nothing is filled from the parent session and no extra
 * per-child request is made.
 *
 * This patch (applied after subagent-live-state.mjs) renders that meta
 * as one segment in the row's secondary line, between the summary title
 * and the mode/activity labels:
 *   harness · model · 思考强度 effort · mode · activity
 * Only fields the entry actually carries appear. The effort label rides
 * a new catalog.metaEffort locale key inserted after each locale's
 * activity.starting entry (the starting+completed pair is the unique
 * anchor; es/pt share the starting word).
 *
 * 0.3.0-rc.1 minified bundle: CatalogRows now renders primaryLabel plus
 * a secondaryLabel span (describeCatalogEntry) and builds `secondary`
 * only for the aria-label. The meta segment therefore rides a prefix
 * anchor on `secondary` (its activity-label expression already carries
 * the live-state starting ternary in prepare order) and is also joined
 * into the visible secondaryLabel span next to the name. The old
 * duplicate-title omission is upstream's describeCatalogEntry already
 * (description becomes the primary label, name the secondary), so it
 * is skipped there; the zh tokens.total tweak anchors on hover.name,
 * which now follows tokens.total in the zh dictionary.
 */
import fs from 'node:fs'

const SUBAGENT_MODULE = '@deepseek-ai/dsh-client-ui-subagent'

const line = (tabs, text) => '\t'.repeat(tabs) + text
const joinLines = (...lines) => lines.join('\n')

function replaceOnce(source, from, to, label) {
  const at = source.indexOf(from)
  if (at < 0) throw new Error(`DSH subagent meta patch: anchor missing for ${label}`)
  if (source.indexOf(from, at + from.length) >= 0) throw new Error(`DSH subagent meta patch: anchor not unique for ${label}`)
  return source.slice(0, at) + to + source.slice(at + from.length)
}

const SECONDARY_FROM = joinLines(
  line(5, 'const secondary = ['),
  line(6, 'summary?.title,'),
  line(6, 'requiresOpening ? t("catalog.migrationRequired") : mode,'),
  line(6, 'activity'),
  line(5, '].filter((value) => value !== void 0).join(" · ");'),
)
const SECONDARY_TO = joinLines(
  line(5, 'const metaText = ['),
  line(6, 'entry.harness,'),
  line(6, 'entry.model,'),
  line(6, 'entry.effort ? t("catalog.metaEffort", { effort: entry.effort }) : void 0'),
  line(5, '].filter((value) => value !== void 0 && value !== "").join(" · ");'),
  line(5, 'const secondary = ['),
  line(6, 'summary?.title,'),
  line(6, 'metaText !== "" ? metaText : void 0,'),
  line(6, 'requiresOpening ? t("catalog.migrationRequired") : mode,'),
  line(6, 'activity'),
  line(5, '].filter((value) => value !== void 0).join(" · ");'),
)

// 0.3.0-rc.1 minified anchors (backtick strings, no spaces/tabs).
// Only the `secondary=[secondaryLabel,mode,` prefix is anchored: the
// rest of that line already carries the live-state starting label when
// this patch runs after subagent-live-state.mjs in prepare-assets.
const SECONDARY_MIN_PREFIX_FROM = 'const secondary=[secondaryLabel,mode,'
const SECONDARY_MIN_PREFIX_TO = 'const metaText=[entry.harness,entry.model,entry.effort?t(`catalog.metaEffort`,{effort:entry.effort}):void 0].filter(value=>value!==void 0&&value!==``).join(` · `);const secondary=[secondaryLabel,metaText!==``?metaText:void 0,mode,'
const VISIBLE_MIN_FROM = 'secondaryLabel!==void 0&&(0,react_jsx_runtime.jsx)(`span`,{className:SubagentCatalog_module_css_default.secondaryLabel,children:secondaryLabel})'
const VISIBLE_MIN_TO = '(secondaryLabel!==void 0||metaText!==``)&&(0,react_jsx_runtime.jsx)(`span`,{className:SubagentCatalog_module_css_default.secondaryLabel,children:[secondaryLabel,metaText!==``?metaText:void 0].filter(value=>value!==void 0).join(` · `)})'
const TOKENS_MIN_FROM = '"tokens.total":`{value} tok`,"hover.name":`名称：{name}`'
const TOKENS_MIN_TO = '"tokens.total":`累计 {value} tok`,"hover.name":`名称：{name}`'

const MIN_LOCALES = [
  { anchor: '"activity.starting":`正在启动`,"activity.completed":`已完成`,', effort: '"catalog.metaEffort":`思考强度 {effort}`,', tail: '"activity.completed":`已完成`,' },
  { anchor: '"activity.starting":`starting`,"activity.completed":`completed`,', effort: '"catalog.metaEffort":`thinking effort {effort}`,', tail: '"activity.completed":`completed`,' },
  { anchor: '"activity.starting":`起動中`,"activity.completed":`完了`,', effort: '"catalog.metaEffort":`思考強度 {effort}`,', tail: '"activity.completed":`完了`,' },
  { anchor: '"activity.starting":`iniciando`,"activity.completed":`completado`,', effort: '"catalog.metaEffort":`esfuerzo de razonamiento {effort}`,', tail: '"activity.completed":`completado`,' },
  { anchor: '"activity.starting":`démarrage`,"activity.completed":`terminé`,', effort: '"catalog.metaEffort":`effort de réflexion {effort}`,', tail: '"activity.completed":`terminé`,' },
  { anchor: '"activity.starting":`wird gestartet`,"activity.completed":`abgeschlossen`,', effort: '"catalog.metaEffort":`Denkaufwand {effort}`,', tail: '"activity.completed":`abgeschlossen`,' },
  { anchor: '"activity.starting":`запускается`,"activity.completed":`завершено`,', effort: '"catalog.metaEffort":`интенсивность рассуждения {effort}`,', tail: '"activity.completed":`завершено`,' },
  { anchor: '"activity.starting":`iniciando`,"activity.completed":`concluído`,', effort: '"catalog.metaEffort":`esforço de raciocínio {effort}`,', tail: '"activity.completed":`concluído`,' },
]

function patchLocalesMin(source) {
  let next = source
  const present = next.split('"catalog.metaEffort":').length - 1
  if (present === MIN_LOCALES.length) return next
  if (present !== 0) throw new Error(`DSH subagent meta patch: partially applied locale entries (${present}/${MIN_LOCALES.length})`)
  for (const locale of MIN_LOCALES) {
    next = replaceOnce(next, locale.anchor, locale.anchor.replace(locale.tail, `${locale.effort}${locale.tail}`), 'catalog.metaEffort locale entry')
  }
  return next
}

function patchSubagentMin(source) {
  let next = source
  if (!next.includes('const metaText=[')) {
    next = replaceOnce(next, SECONDARY_MIN_PREFIX_FROM, SECONDARY_MIN_PREFIX_TO, 'catalog row secondary meta segment')
    next = replaceOnce(next, VISIBLE_MIN_FROM, VISIBLE_MIN_TO, 'visible catalog row meta segment')
    next = patchLocalesMin(next)
  }
  if (next.includes(TOKENS_MIN_FROM)) {
    next = replaceOnce(next, TOKENS_MIN_FROM, TOKENS_MIN_TO, 'zh tokens total label')
  }
  return next
}

// One entry per locale dictionary, keyed by that dictionary's existing
// activity.starting + activity.completed pair (installed by
// subagent-live-state.mjs). catalog.metaEffort rides between them.
const LOCALES = [
  {
    anchor: ['"activity.starting": "正在启动",', '"activity.completed": "已完成",'],
    effort: '"catalog.metaEffort": "思考强度 {effort}",',
  },
  {
    anchor: ['"activity.starting": "starting",', '"activity.completed": "completed",'],
    effort: '"catalog.metaEffort": "thinking effort {effort}",',
  },
  {
    anchor: ['"activity.starting": "起動中",', '"activity.completed": "完了",'],
    effort: '"catalog.metaEffort": "思考強度 {effort}",',
  },
  {
    anchor: ['"activity.starting": "iniciando",', '"activity.completed": "completado",'],
    effort: '"catalog.metaEffort": "esfuerzo de razonamiento {effort}",',
  },
  {
    anchor: ['"activity.starting": "démarrage",', '"activity.completed": "terminé",'],
    effort: '"catalog.metaEffort": "effort de réflexion {effort}",',
  },
  {
    anchor: ['"activity.starting": "wird gestartet",', '"activity.completed": "abgeschlossen",'],
    effort: '"catalog.metaEffort": "Denkaufwand {effort}",',
  },
  {
    anchor: ['"activity.starting": "запускается",', '"activity.completed": "завершено",'],
    effort: '"catalog.metaEffort": "интенсивность рассуждения {effort}",',
  },
  {
    anchor: ['"activity.starting": "iniciando",', '"activity.completed": "concluído",'],
    effort: '"catalog.metaEffort": "esforço de raciocínio {effort}",',
  },
]

function patchLocales(source) {
  let next = source
  const present = next.split('"catalog.metaEffort":').length - 1
  if (present === LOCALES.length) return next
  if (present !== 0) throw new Error(`DSH subagent meta patch: partially applied locale entries (${present}/${LOCALES.length})`)
  for (const locale of LOCALES) {
    const from = joinLines(line(3, locale.anchor[0]), line(3, locale.anchor[1]))
    const to = joinLines(line(3, locale.anchor[0]), line(3, locale.effort), line(3, locale.anchor[1]))
    next = replaceOnce(next, from, to, 'catalog.metaEffort locale entry')
  }
  return next
}

function patchSubagent(source) {
  if (source.includes(SECONDARY_MIN_PREFIX_FROM) || source.includes('const metaText=[') || source.includes(VISIBLE_MIN_FROM) || source.includes('[secondaryLabel,metaText!==``?metaText:void 0,mode,')) return patchSubagentMin(source)
  let next = source
  if (!next.includes('const metaText = [')) {
    next = replaceOnce(next, SECONDARY_FROM, SECONDARY_TO, 'catalog row secondary meta segment')
    next = patchLocales(next)
  }
  if (!next.includes('summary?.title === label')) {
    next = replaceOnce(next, 'summary?.title,', 'summary?.title === label || /^[-*]\\s*(?:审批|写入|只读)(?:[：:].*)?$/.test(summary?.title ?? "") ? void 0 : summary?.title,', 'omit duplicate subagent title')
  }
  next = next.replace('"tokens.total": "{value} tok",\n\t\t\t"loading.label": "正在加载子智能体…"', '"tokens.total": "累计 {value} tok",\n\t\t\t"loading.label": "正在加载子智能体…"')
  return next
}

/**
 * Patch one copied DSH client bundle in place. Must run after
 * applySubagentLiveStatePatch: the activity.starting locale anchors it
 * extends are installed by that patch.
 *
 * @param module - scanPackages module record (`{ id, ... }`) or the module id string.
 * @param file - path of the copied `client.js` to rewrite.
 * @returns true when the file was changed, false when already patched or not the subagent module.
 */
export function applySubagentMetaPatch(module, file) {
  const id = typeof module === 'string' ? module : module?.id ?? module?.name ?? ''
  if (id !== SUBAGENT_MODULE) return false
  const source = fs.readFileSync(file, 'utf8')
  if (!source.includes('const secondary = [') && !source.includes(SECONDARY_MIN_PREFIX_FROM) && !source.includes('const metaText=[')) throw new Error('DSH subagent meta patch: secondary anchor missing')
  const next = patchSubagent(source)
  if (next === source) return false
  fs.writeFileSync(file, next)
  return true
}

export default applySubagentMetaPatch
