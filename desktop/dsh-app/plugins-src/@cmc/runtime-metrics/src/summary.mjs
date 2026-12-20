// Tool-row presentation rules: folded summaries, row state, bash
// settlement, and the on-expand detail fetch guard. Pure functions over
// plain block/argument data; the bundle patches only wire them in.
import { isZhLocale, stripLeadingBlankLines } from './format.mjs'
import { canonicalToolName } from './tool-names.mjs'
import { subagentActionSummary } from './subagent.mjs'

const SUMMARY_KEYS = {
  bash: ['command', 'description'],
  read: ['path', 'file_path', 'url'],
  search: ['query', 'pattern', 'url'],
  write: ['path', 'file_path'],
  edit: ['path', 'file_path'],
  code: ['description'],
  others: [],
}

function parseArgs(argsRaw) {
  try {
    return JSON.parse(argsRaw)
  } catch {
    return undefined
  }
}

function firstLine(text) {
  const at = text.indexOf('\n')
  return at === -1 ? text : text.slice(0, at)
}

function pickString(args, keys) {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

/**
 * Folded-row summary source. Generic (`others`) tools fold to their name
 * alone (empty here; the row prepends the name): argument values stay in
 * the expanded body. Shell rows show the executed command — the whole
 * text past leading blank lines — ahead of any description.
 */
export function deriveSummary(variant, argsRaw) {
  if (variant === 'others') return ''
  const parsed = parseArgs(argsRaw)
  if (typeof parsed !== 'object' || parsed === null) {
    return variant === 'bash' ? stripLeadingBlankLines(argsRaw) : firstLine(argsRaw)
  }
  const args = parsed
  if (variant === 'search' && Array.isArray(args.queries)) {
    const queries = args.queries.filter((query) => typeof query === 'string' && query !== '')
    if (queries.length > 0) return queries.map(firstLine).join(', ')
  }
  const picked = pickString(args, SUMMARY_KEYS[variant] ?? [])
  if (picked !== undefined) return variant === 'bash' ? stripLeadingBlankLines(picked) : firstLine(picked)
  if (variant === 'bash') {
    for (const value of Object.values(args)) {
      if (typeof value === 'string' && value !== '') return stripLeadingBlankLines(value)
    }
  }
  return variant === 'bash' ? stripLeadingBlankLines(argsRaw) : firstLine(argsRaw)
}

/** Deferred history placeholders carry `detailsDeferred: true` in their preview arguments. */
export function argsAreDeferred(argsRaw) {
  if (typeof argsRaw !== 'string' || argsRaw === '') return false
  try {
    const parsed = JSON.parse(argsRaw)
    return !!parsed && typeof parsed === 'object' && parsed.detailsDeferred === true
  } catch {
    return false
  }
}

/**
 * Whether expanding a row must fetch full details (`cmc:tool-detail`).
 * Existing output does not block the fetch: a row can carry output yet
 * still lack arguments. A deferred preview counts as missing arguments.
 */
export function shouldRequestToolDetail({ expanded, fetchedDetail, callId, bodyRaw, diff } = {}) {
  if (expanded || fetchedDetail || !callId || diff) return false
  return !bodyRaw || argsAreDeferred(bodyRaw)
}

/** Row state, including interim `meta.running` results that render as running. */
export function toolRowState(block, done, stopped) {
  if (!done) return block.phase === 'preparing' ? 'preparing' : 'running'
  if (block.error?.code === 'interrupted') return 'stopped'
  const meta = block.meta
  if (typeof meta === 'object' && meta !== null && !Array.isArray(meta) && meta.running === true) return 'running'
  return block.isError || stopped ? 'error' : 'ok'
}

/** Bash folded summary: a shell terminal card's command wins over every description. */

export function shortCommand(value) {
  if (typeof value !== 'string') return value
  const command = value.trim().replace(/^(?:"[^"]*[\\/]?(?:powershell|pwsh)(?:\.exe)?"|(?:[^\s"]*[\\/])?(?:powershell|pwsh)(?:\.exe)?)\s+(?:(?:-NoProfile|-NonInteractive|-NoLogo|-ExecutionPolicy\s+\S+)\s+)*-(?:Command|c)\s+/i, '')
  // Codex quotes a single -Command argument in adjacent single/double
  // quoted fragments. Decode only the display copy, never the tool payload.
  let text = command
  if (command !== value.trim()) {
    const fragments = command.match(/'[^']*'|"(?:\\.|[^"\\])*"/g)
    text = fragments?.join('') === command
      ? fragments.map(part => part.slice(1, -1)).join('')
      : command.replace(/^(['"])([\s\S]*)\1$/, '$2')
  }
  const body = text.trim()
    .replace(/^(?:(?:\[Console\]::OutputEncoding|\$OutputEncoding)\s*=\s*(?:\[(?:System\.)?Text\.UTF8Encoding\]::new\(\$false\)|\[(?:System\.)?Text\.Encoding\]::UTF8)\s*;\s*)+/i, '')
    .replace(/^\$env:Path\s*=\s*(?:(?:'[^']*'|"[^"]*")\s*\+\s*\$env:Path|\[Environment\]::GetEnvironmentVariable\(['"]Path['"],\s*['"]Machine['"]\)\s*\+\s*['"];['"]\s*\+\s*\[Environment\]::GetEnvironmentVariable\(['"]Path['"],\s*['"]User['"]\))\s*;\s*/i, '')
    .replace(/^Remove-Item\s+Env:CODEX_MOBILE_CONTROL_AGENTS,Env:CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE\s+-ErrorAction\s+SilentlyContinue\s*;\s*/i, '')
  if (!body || (body === value.trim() && command === value.trim())) return value
  return body.replace(/^Set-Location\s+(?:'[^']+'|"[^"]+"|[^\s;]+)\s*;\s*(?=\S)/i, '')
}

export function fileLabel(path) {
  return path?.split(/[\\/]/).pop() || path
}

function imageTarget(value) {
  if (typeof value !== 'string') return
  const line = value.slice(0, 4096).trim()
  const match = /^!\[[^\]\n]*\]\((?:<([^>\n]+)>|([^\n]+))\)\s*$/.exec(line)
  const src = match?.[1] ?? match?.[2] ?? /^<img\b[^>]*?\bsrc=["']([^"']+)["'][^>]*>$/i.exec(line)?.[1] ?? line
  if (!/\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(src) || /^(?:[a-z]+:\/\/|data:|\\\\|\/\/)|[<>\r\n]/i.test(src)) return
  try { return decodeURIComponent(src) } catch { return src }
}

export function filePresentation({toolName, variant, filePath, fileTargets, diffBody, inputRaw, outputText, summary}) {
  const name = canonicalToolName(toolName)
  if (!['read', 'read_image', 'write', 'edit', 'apply_patch'].includes(name)) return
  if (fileTargets?.length) return {label: fileTargets.map(t => fileLabel(t.filePath ?? t.label)).join(', ')}
  const diffs = diffBody?.card?.diffs
  if (diffs?.length) {
    const labels = [...new Set(diffs.map(d => fileLabel(d.path)).filter(Boolean))]
    if (labels.length) return {label: labels.join(', ')}
  }
  const args = !filePath && inputRaw && inputRaw.length < 65536 ? parseArgs(inputRaw) : null
  const path = filePath || (args && pickString(args, ['file_path','path','filePath','Path','TargetFile','AbsolutePath','notebook_path']))
  if (name === 'read_image' || (name === 'read' && /^\s*(?:!\[|<img\b)/i.test(outputText))) {
    const image = imageTarget(outputText) || imageTarget(path) || imageTarget(summary) || imageTarget(inputRaw)
    if (image) return {label: fileLabel(image), image}
  }
  if (path && !/^https?:/i.test(path)) return {label: fileLabel(path)}
  const patch = name === 'apply_patch' && /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(args?.patch || args?.input || inputRaw)
  if (patch) return {label: fileLabel(patch[1].trim())}
}

export function bashNormalSummary(terminalModel, description, modelSummary) {
  if (terminalModel?.copy?.kind === 'shell') return shortCommand(stripLeadingBlankLines(terminalModel.copy.command))
  return shortCommand(description ?? modelSummary)
}

/**
 * Bash settlement line. Never replaces a non-empty command summary: status
 * stays in the hidden label, `data-state`, tone class, and exit badge.
 */
export function bashSettlementLine({ exitLabel, state, normalSummary, errorSummary, stoppedLabel }) {
  if (exitLabel !== null) return null
  if (state === 'error') return normalSummary.trim() !== '' ? null : errorSummary ?? null
  if (state === 'stopped') return normalSummary.trim() !== '' ? null : stoppedLabel
  return null
}

export function toolDiffBody(diff, fetchedDetail) {
  return diff ?? (fetchedDetail?.diffs?.length ? { card: { diffs: fetchedDetail.diffs } } : null)
}

export function toolInputRaw(bodyRaw, fetchedDetail) {
  return bodyRaw && !argsAreDeferred(bodyRaw) ? bodyRaw : fetchedDetail?.arguments ?? bodyRaw
}

export function mergeBashRowModel(baseModel, fetchedDetail) {
  if (!fetchedDetail?.arguments && !fetchedDetail?.output) return baseModel
  return {
    ...baseModel,
    bodyRaw:
      baseModel.bodyRaw && !argsAreDeferred(baseModel.bodyRaw)
        ? baseModel.bodyRaw
        : fetchedDetail.arguments ?? baseModel.bodyRaw ?? null,
    output: baseModel.output ?? fetchedDetail.output ?? null,
    summary: fetchedDetail.arguments ? deriveSummary(baseModel.variant, fetchedDetail.arguments) : baseModel.summary,
  }
}

export function mergeBashTerminalBlock(block, toolName, fetchedDetail) {
  if (!fetchedDetail?.arguments || !('kind' in block) || block.call?.argsRaw) return block
  return { ...block, call: { name: block.name || toolName, argsRaw: fetchedDetail.arguments } }
}

export function appendPatchFallbackTarget(targets, args, display) {
  if (targets.length !== 0) return
  const fallbackPath = args.complete('path') ? args.text('path') : args.complete('file_path') ? args.text('file_path') : void 0
  if (fallbackPath) targets.push({ id: 0, label: display(fallbackPath), filePath: fallbackPath })
}

export function toolRowSummary({ toolName, variant, titleKey, primarySummary, argsRaw, done, resultText, locale, formatPath }) {
  const base =
    variant === 'others'
      ? ''
      : variant === 'bash' && argsRaw !== null && argsRaw !== ''
        ? formatPath(shortCommand(deriveSummary(variant, argsRaw)))
        : toolName === 'apply_patch' || primarySummary !== '' || argsRaw === null
          ? primarySummary
          : argsRaw === ''
            ? ''
            : formatPath(deriveSummary(variant, argsRaw))
  const subagentSummaryText = subagentActionSummary({
    toolName,
    argsRaw,
    done,
    resultText,
    zh: isZhLocale(locale),
  })
  return [titleKey === 'tool.title.generic' ? toolName : '', subagentSummaryText ?? base].filter(Boolean).join(' · ')
}
