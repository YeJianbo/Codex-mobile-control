/**
 * Header subagent catalog distinguishes a still-starting child from a
 * running one (@deepseek-ai/dsh-client-ui-subagent).
 *
 * The gateway adapter now reports each catalog entry's real activity:
 * "starting" while the child task is accepted but its turn is not yet
 * confirmed running, "running" once it is, "inactive" when finished.
 * Upstream discarded the adapter's activity and re-derived it from the
 * session status store, where a starting child (thread row not yet
 * "running") read as inactive — the header fell back to the finished
 * history total (e.g. "196 subagents") and the panel did not lead with
 * the child that was just created in the same turn.
 *
 * This patch (applied after subagent-count.mjs, whose displayCount
 * lines it extends):
 * - preserves an adapter-reported "starting"/"running" activity in the
 *   catalog derivation instead of overwriting it with the status store;
 * - labels starting rows with a dedicated activity string and an
 *   ongoing dot, and measures their duration like running rows;
 * - counts starting children as live in the header badge with their
 *   own count wording ("N subagents starting") when nothing is running
 *   yet, instead of the finished-history total. Finished history keeps
 *   its existing total wording and cursor paging untouched.
 *
 * 0.3.0-rc.1 minified bundle: the header count variant (and its
 * displayCount/badge-dot lines, plus count.* locales) is removed
 * upstream, so the badge extension is skipped there. The catalog-row
 * parts map onto the minified anchors: activityDuration's `end`, the
 * entryActivityLabel call inside CatalogRows' secondary (starting
 * label ahead of the shared running/completed/inactive helper), the
 * StateDot state, deriveCatalogs' activity derivation (now via the
 * isRunning helper), and backtick activity.starting locale entries
 * between activity.running and activity.completed. The Session-panel
 * flat list has no starting status upstream and keeps its shape.
 */
import fs from 'node:fs'

const SUBAGENT_MODULE = '@deepseek-ai/dsh-client-ui-subagent'

const line = (tabs, text) => '\t'.repeat(tabs) + text
const joinLines = (...lines) => lines.join('\n')

function replaceOnce(source, from, to, label) {
  const at = source.indexOf(from)
  if (at < 0) throw new Error(`DSH subagent live-state patch: anchor missing for ${label}`)
  if (source.indexOf(from, at + from.length) >= 0) throw new Error(`DSH subagent live-state patch: anchor not unique for ${label}`)
  return source.slice(0, at) + to + source.slice(at + from.length)
}

const DURATION_FROM = 'const end = activity === "running" ? now : timing.active.through;'
const DURATION_TO = 'const end = activity === "running" || activity === "starting" ? now : timing.active.through;'

const LABEL_FROM = 'entry.activity === "running" ? t("activity.running")'
const LABEL_TO = 'entry.activity === "starting" ? t("activity.starting") : entry.activity === "running" ? t("activity.running")'

const DOT_FROM = 'state: entry.activity === "running" ? "ongoing" : completed ? "done" : "idle"'
const DOT_TO = 'state: entry.activity === "running" || entry.activity === "starting" ? "ongoing" : completed ? "done" : "idle"'

const DERIVE_FROM = line(7, 'activity: (statuses.get(entry.id)?.running ?? summaries[entry.id]?.running) === true ? "running" : "inactive"')
const DERIVE_TO = line(7, 'activity: entry.activity === "starting" || entry.activity === "running" ? entry.activity : (statuses.get(entry.id)?.running ?? summaries[entry.id]?.running) === true ? "running" : "inactive"')

// Lines installed by subagent-count.mjs; extended here so the badge
// counts starting children as live instead of showing the history total.
const DISPLAY_FROM = joinLines(
  line(3, 'const displayCount = runningCount || Math.max(historyTotal ?? 0, directCount);'),
  line(3, 'const displayCountKey = runningCount > 0 ? runningCountKey : displayCount === 1 ? "count.total.one" : "count.total.other";'),
)
const DISPLAY_TO = joinLines(
  line(3, 'const startingCount = directChildren.filter((entry) => entry.activity === "starting").length;'),
  line(3, 'const displayCount = (runningCount + startingCount) || Math.max(historyTotal ?? 0, directCount);'),
  line(3, 'const displayCountKey = runningCount > 0 ? runningCountKey : startingCount > 0 ? (displayCount === 1 ? "count.starting.one" : "count.starting.other") : displayCount === 1 ? "count.total.one" : "count.total.other";'),
)

const SLOT_FROM = 'runningCount > 0 && (0, react_jsx_runtime.jsx)("span", {'
const SLOT_TO = '(runningCount + startingCount) > 0 && (0, react_jsx_runtime.jsx)("span", {'

// 0.3.0-rc.1 minified anchors (backtick strings, no spaces/tabs).
const DURATION_MIN_FROM = 'const end=activity===`running`?now:timing.active.through;'
const DURATION_MIN_TO = 'const end=activity===`running`||activity===`starting`?now:timing.active.through;'
const LABEL_MIN_FROM = 'entryActivityLabel(external,entry.activity===`running`,completed,t)'
const LABEL_MIN_TO = 'entry.activity===`starting`&&!external?t(`activity.starting`):entryActivityLabel(external,entry.activity===`running`,completed,t)'
const DOT_MIN_FROM = 'const dotState=entry.activity===`running`?`ongoing`:completed?`done`:`idle`;'
const DOT_MIN_TO = 'const dotState=entry.activity===`running`||entry.activity===`starting`?`ongoing`:completed?`done`:`idle`;'
const DERIVE_MIN_FROM = 'activity:isRunning(summaries,statuses,entry.id)?`running`:`inactive`'
const DERIVE_MIN_TO = 'activity:entry.activity===`starting`||entry.activity===`running`?entry.activity:isRunning(summaries,statuses,entry.id)?`running`:`inactive`'

const MIN_LOCALES = [
  ['"activity.running":`正在运行`,', '"activity.starting":`正在启动`,'],
  ['"activity.running":`running`,', '"activity.starting":`starting`,'],
  ['"activity.running":`実行中`,', '"activity.starting":`起動中`,'],
  ['"activity.running":`corriendo`,', '"activity.starting":`iniciando`,'],
  ['"activity.running":`courir`,', '"activity.starting":`démarrage`,'],
  ['"activity.running":`laufen`,', '"activity.starting":`wird gestartet`,'],
  ['"activity.running":`бег`,', '"activity.starting":`запускается`,'],
  ['"activity.running":`correndo`,', '"activity.starting":`iniciando`,'],
]

function patchLocalesMin(source) {
  let next = source
  const present = next.split('"activity.starting":').length - 1
  if (present === MIN_LOCALES.length) return next
  if (present !== 0) throw new Error(`DSH subagent live-state patch: partially applied locale entries (${present}/${MIN_LOCALES.length})`)
  for (const [running, starting] of MIN_LOCALES) {
    next = replaceOnce(next, running, `${running}${starting}`, 'activity.starting locale entry')
  }
  return next
}

function patchSubagentMin(source) {
  let next = source
  next = replaceOnce(next, DURATION_MIN_FROM, DURATION_MIN_TO, 'starting rows measure duration like running rows')
  next = replaceOnce(next, LABEL_MIN_FROM, LABEL_MIN_TO, 'starting row label')
  next = replaceOnce(next, DOT_MIN_FROM, DOT_MIN_TO, 'starting row dot')
  next = replaceOnce(next, DERIVE_MIN_FROM, DERIVE_MIN_TO, 'preserve adapter live activity in catalog derivation')
  next = patchLocalesMin(next)
  return next
}

// One entry per locale dictionary, keyed by that dictionary's existing
// running labels. activity.starting rides the activity.running line;
// count.starting.* rides count.running.other.
const LOCALES = [
  {
    running: '"activity.running": "正在运行",',
    starting: '"activity.starting": "正在启动",',
    countRunning: '"count.running.other": "{count} 个子智能体，正在运行",',
    countStarting: ['"count.starting.one": "{count} 个子智能体，正在启动",', '"count.starting.other": "{count} 个子智能体，正在启动",'],
  },
  {
    running: '"activity.running": "running",',
    starting: '"activity.starting": "starting",',
    countRunning: '"count.running.other": "{count} subagents running",',
    countStarting: ['"count.starting.one": "{count} subagent starting",', '"count.starting.other": "{count} subagents starting",'],
  },
  {
    running: '"activity.running": "実行中",',
    starting: '"activity.starting": "起動中",',
    countRunning: '"count.running.other": "実行中のサブエージェント{count}件",',
    countStarting: ['"count.starting.one": "起動中のサブエージェント{count}件",', '"count.starting.other": "起動中のサブエージェント{count}件",'],
  },
  {
    running: '"activity.running": "corriendo",',
    starting: '"activity.starting": "iniciando",',
    countRunning: '"count.running.other": "Subagentes {count} ejecutándose",',
    countStarting: ['"count.starting.one": "Subagente {count} iniciándose",', '"count.starting.other": "Subagentes {count} iniciándose",'],
  },
  {
    running: '"activity.running": "courir",',
    starting: '"activity.starting": "démarrage",',
    countRunning: `"count.running.other": "Sous-agents {count} en cours d'exécution",`,
    countStarting: [`"count.starting.one": "Sous-agent {count} en cours de démarrage",`, `"count.starting.other": "Sous-agent {count} en cours de démarrage",`],
  },
  {
    running: '"activity.running": "laufen",',
    starting: '"activity.starting": "wird gestartet",',
    countRunning: '"count.running.other": "{count} Subagenten laufen",',
    countStarting: ['"count.starting.one": "{count} Subagent wird gestartet",', '"count.starting.other": "{count} Subagenten werden gestartet",'],
  },
  {
    running: '"activity.running": "бег",',
    starting: '"activity.starting": "запускается",',
    countRunning: '"count.running.other": "Субагенты {count} работают",',
    countStarting: ['"count.starting.one": "Субагент {count} запускается",', '"count.starting.other": "Субагенты {count} запускаются",'],
  },
  {
    running: '"activity.running": "correndo",',
    starting: '"activity.starting": "iniciando",',
    countRunning: '"count.running.other": "{count} subagentes em execução",',
    countStarting: ['"count.starting.one": "{count} subagente iniciando",', '"count.starting.other": "{count} subagentes iniciando",'],
  },
]

function patchLocales(source) {
  let next = source
  const present = next.split('"activity.starting":').length - 1
  if (present === LOCALES.length) return next
  if (present !== 0) throw new Error(`DSH subagent live-state patch: partially applied locale entries (${present}/${LOCALES.length})`)
  for (const locale of LOCALES) {
    next = replaceOnce(next, locale.running, `${locale.running}\n${line(3, locale.starting)}`, 'activity.starting locale entry')
    next = replaceOnce(next, locale.countRunning, `${locale.countRunning}\n${line(3, locale.countStarting[0])}\n${line(3, locale.countStarting[1])}`, 'count.starting locale entries')
  }
  return next
}

function patchSubagent(source) {
  if (source.includes('entry.activity === "starting"')) return source
  if (source.includes('entry.activity===`starting`')) return source
  if (source.includes(DERIVE_MIN_FROM)) return patchSubagentMin(source)
  let next = source
  next = replaceOnce(next, DURATION_FROM, DURATION_TO, 'starting rows measure duration like running rows')
  next = replaceOnce(next, LABEL_FROM, LABEL_TO, 'starting row label')
  next = replaceOnce(next, DOT_FROM, DOT_TO, 'starting row dot')
  next = replaceOnce(next, DERIVE_FROM, DERIVE_TO, 'preserve adapter live activity in catalog derivation')
  next = replaceOnce(next, DISPLAY_FROM, DISPLAY_TO, 'header badge counts starting children as live')
  next = replaceOnce(next, SLOT_FROM, SLOT_TO, 'header activity dot for starting children')
  next = patchLocales(next)
  return next
}

/**
 * Patch one copied DSH client bundle in place. Must run after
 * applySubagentCountPatch: the header displayCount lines it extends are
 * installed by that patch.
 *
 * @param module - scanPackages module record (`{ id, ... }`) or the module id string.
 * @param file - path of the copied `client.js` to rewrite.
 * @returns true when the file was changed, false when already patched or not the subagent module.
 */
export function applySubagentLiveStatePatch(module, file) {
  const id = typeof module === 'string' ? module : module?.id ?? module?.name ?? ''
  if (id !== SUBAGENT_MODULE) return false
  const source = fs.readFileSync(file, 'utf8')
  if (!source.includes('const runningCountKey') && !source.includes(DERIVE_MIN_FROM)) throw new Error('DSH subagent live-state patch: runningCountKey anchor missing')
  const next = patchSubagent(source)
  if (next === source) return false
  fs.writeFileSync(file, next)
  return true
}

export default applySubagentLiveStatePatch
