// Build the runtime helpers into the locked DSH factories. Only anchor
// and render-site changes belong here; behaviour lives in @cmc/runtime-metrics.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'

const CHAT_MODULE = '@deepseek-ai/dsh-client-ui-chat'
const TOOL_MODULE = '@deepseek-ai/dsh-client-ui-tool'
const CONVERSATION_MODULE = '@deepseek-ai/dsh-client-ui-conversation'

function replaceOnce(source, from, to, label) {
  const at = source.indexOf(from)
  if (at < 0) throw new Error(`DSH runtime metrics patch: anchor missing for ${label}`)
  if (source.indexOf(from, at + from.length) >= 0) throw new Error(`DSH runtime metrics patch: anchor not unique for ${label}`)
  return source.slice(0, at) + to + source.slice(at + from.length)
}

function replaceSpan(source, startMarker, endMarker, replacement, label, endInclusive = false) {
  const start = source.indexOf(startMarker)
  if (start < 0) return source
  if (source.indexOf(startMarker, start + startMarker.length) >= 0) throw new Error(`DSH runtime metrics patch: anchor not unique for ${label}`)
  const endAt = source.indexOf(endMarker, start + startMarker.length)
  if (endAt < 0) throw new Error(`DSH runtime metrics patch: anchor missing end for ${label}`)
  const end = endInclusive ? endAt + endMarker.length : endAt
  return source.slice(0, start) + replacement + source.slice(end)
}

/**
 * Apply exact single-site replacements. A hunk whose replacement is already
 * present (and whose original is gone) is skipped, so re-running the whole
 * patch on an already-patched file is a no-op rather than an error.
 */
function applyHunks(source, hunks, label) {
  let next = source
  for (const hunk of hunks) {
    // `whenPresent` marks hunks whose feature only exists in the locked
    // bundle (e.g. patchSummary): on a bundle without it there is nothing
    // to patch, while a changed anchor inside a present feature still
    // fails loudly below.
    if (hunk.whenPresent && !next.includes(hunk.whenPresent)) continue
    const hasFrom = next.includes(hunk.from)
    const hasTo = next.includes(hunk.to)
    if (hasTo && !hasFrom) continue
    if (hasFrom && hasTo) throw new Error(`DSH runtime metrics patch: partially applied hunk ${hunk.label} (${label})`)
    if (!hasFrom) throw new Error(`DSH runtime metrics patch: anchor missing for ${hunk.label} (${label})`)
    next = replaceOnce(next, hunk.from, hunk.to, hunk.label)
  }
  return next
}

// --- injected runtime-metrics module ------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const METRICS_ENTRY = path.join(here, '..', 'plugins-src', '@cmc', 'runtime-metrics', 'src', 'index.mjs')
const METRICS_MARKER = '/* cmc-runtime-metrics */'
let metricsBundleCache = null

/**
 * Bundle the runtime-metrics modules once per process. The IIFE declares
 * `var __cmcRuntimeMetrics` at the injection site — inside the target
 * factory — so the namespace is factory-local, not a global.
 */
function runtimeMetricsBundle() {
  if (metricsBundleCache === null) {
    const result = buildSync({
      entryPoints: [METRICS_ENTRY],
      bundle: true,
      write: false,
      format: 'iife',
      globalName: '__cmcRuntimeMetrics',
      platform: 'browser',
      target: 'es2022',
      charset: 'utf8',
      absWorkingDir: path.join(here, '..'),
    })
    metricsBundleCache = METRICS_MARKER + '\n' + result.outputFiles[0].text
  }
  return metricsBundleCache
}

function injectRuntimeMetrics(source, anchors, label) {
  if (source.includes(METRICS_MARKER)) return source
  const bundle = runtimeMetricsBundle()
  for (const anchor of anchors) {
    if (source.includes(anchor)) return replaceOnce(source, anchor, bundle + anchor, label)
  }
  throw new Error(`DSH runtime metrics patch: anchor missing for ${label}`)
}

// --- chat bundle ----------------------------------------------------------------

const REASONING_FROM = 'usage.reasoningTokens!==void 0&&(0,react_jsx_runtime.jsx)(`span`,{className:stat_dialog_module_css_default.reasoning,children:t(`message.turnUsage.reasoning`,{tokens:formatExactCount(usage.reasoningTokens,t)})})'
const REASONING_TO = '__cmcRuntimeMetrics.renderTurnReasoning(react_jsx_runtime,usage,t,formatExactCount,stat_dialog_module_css_default.reasoning)'

const CHAT_HUNKS = [
  // Reattached sessions may have no reliable start time. Use the stock
  // untimed label, which also avoids the running row's one-second timer.
  {
    label: 'untimed running status',
    whenPresent: 'function RunningStatus(',
    from: '(RunningStatus,{startTime:runningStartTime,paused:disconnected,holding,t}',
    to: '(RunningStatus,{paused:disconnected,holding,t}',
  },
  {
    label: 'only the bottom usage pill uses compact Chinese token units',
    from: '...reading(t(`message.turnUsage.count`,{count:formatTokens(total,t)}),cacheHitText),title:t(`stats.dialog.usageTitle`),',
    to: '...reading(__cmcRuntimeMetrics.usagePillLabel(total,t,formatTokens),cacheHitText),title:t(`stats.dialog.usageTitle`),',
  },
  {
    label: 'billedInputTokens treats unreported buckets as absent',
    from: 'return usage.uncachedInputTokens+usage.cacheReadTokens+usage.cacheWriteTokens',
    to: 'return __cmcRuntimeMetrics.billedInputTokens(usage)',
  },
  {
    label: 'cacheHitPercent guards unreported cache reads',
    from: 'return formatCacheHitPercent(usage.cacheReadTokens,denominator)',
    to: 'return __cmcRuntimeMetrics.cacheHitPercent(usage,denominator,formatCacheHitPercent)',
  },
  {
    label: 'speed requires measured decode tokens',
    from: 'const speed=stats.decodeMs>0?decodeSpeed(stats,t):null;',
    to: 'const speed=__cmcRuntimeMetrics.measuredDecodeSpeed(stats,t,decodeSpeed);',
  },
  {
    label: 'TTFT row requires a reported ttftMs',
    from: 'stats.ttftSteps>0&&(0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment,{children:[(0,react_jsx_runtime.jsx)(`dt`,{children:t(`stats.dialog.ttft`)}),(0,react_jsx_runtime.jsx)(`dd`,{children:formatDuration(stats.ttftMs/stats.ttftSteps,t)})]}),',
    to: '__cmcRuntimeMetrics.renderTtftRow(react_jsx_runtime,stats,t,formatDuration),',
  },
  {
    label: 'session usage pill hides unreported buckets',
    from: 'if(usage===void 0||billedInputTokens(usage)===0&&usage.outputTokens===0)return null;',
    to: 'if(!__cmcRuntimeMetrics.hasSessionUsagePill(usage,billedInputTokens))return null;',
  },
  {
    label: 'cache-read row requires a reported bucket',
    from: '(0,react_jsx_runtime.jsx)(`dt`,{children:t(`message.turnUsage.cacheRead`)}),(0,react_jsx_runtime.jsx)(`dd`,{children:exactCount(usage.cacheReadTokens,t)})',
    to: '__cmcRuntimeMetrics.renderCacheReadRow(react_jsx_runtime,usage,t,exactCount)',
  },
  {
    label: 'cache-write row requires a reported bucket',
    from: 'usage.cacheWriteTokens!==0&&(0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment,{children:[(0,react_jsx_runtime.jsx)(`dt`,{children:t(`message.turnUsage.cacheWrite`)}),(0,react_jsx_runtime.jsx)(`dd`,{children:exactCount(usage.cacheWriteTokens,t)})]}),',
    to: '__cmcRuntimeMetrics.renderCacheWriteRow(react_jsx_runtime,usage,t,exactCount),',
  },
  {
    label: 'reasoning tokens require a reported number',
    from: REASONING_FROM,
    to: REASONING_TO,
  },
  {
    label: 'per-turn route labels drop gateway namespaces and placeholder providers',
    from: 'const routes=usage.routes?.map(route=>`${route.provider}/${route.model}`).join(`, `)??``;',
    to: 'const routes=__cmcRuntimeMetrics.routeLabel(usage.routes);',
  },
  {
    label: 'turn duration is shown for failed and stopped turns',
    from: 'const duration=elapsedMs===void 0||stopped||reason===`error`?void 0:formatRunDuration(elapsedMs,t);',
    to: 'const duration=elapsedMs===void 0?void 0:formatRunDuration(elapsedMs,t);',
  },
  {
    label: 'turn duration separator after failed/stopped label',
    from: 'children:[label,duration?.map((part,index)=>(0,react_jsx_runtime.jsx)(`span`,{',
    to: 'children:[label,duration!==void 0&&(stopped||reason===`error`)?` · `:null,duration?.map((part,index)=>(0,react_jsx_runtime.jsx)(`span`,{',
  },
  {
    label: 'repeated tool result keeps call name and args',
    from: 'const result=rootResult(match,root!==void 0&&!(`kind`in root)&&root.phase===`start`?root:void 0);',
    to: 'const result=rootResult(match,root!==void 0&&(!(`kind`in root)&&root.phase===`start`||`kind`in root)?root:void 0);',
  },
  {
    // The condition above admits a settled result block as `previous`, but
    // result blocks carry their arguments at `call.argsRaw`, not at the
    // top-level `argsRaw` only pre-result blocks have.
    label: 'repeated tool result keeps call arguments from the previous result block',
    from: 'call:previous===void 0?null:{name:previous.name,argsRaw:previous.argsRaw},',
    to: 'call:previous===void 0?null:{name:previous.name,argsRaw:previous.argsRaw??previous.call?.argsRaw},',
  },
  {
    label: 'process activity canonicalizes gateway tool names',
    from: 'function activity(name){if(name===`read`)return`read`;',
    to: 'function activity(name){name=__cmcRuntimeMetrics.activityName(name);if(name===`read`)return`read`;',
  },
]

const GLOBAL_ROW = '__cmcRuntimeMetrics.renderGlobalUsageRow(react_jsx_runtime,usage,t,exactCount)'
const GLOBAL_ANCHOR_FROM = 'exactCount(usage.outputTokens,t)})]})})});const CHAT_SYNTHETIC_SEQ_OFFSETS='
const GLOBAL_ANCHOR_TO = 'exactCount(usage.outputTokens,t)}),' + GLOBAL_ROW + ']})})});const CHAT_SYNTHETIC_SEQ_OFFSETS='

// One entry per locale dictionary in the pinned chat bundle, keyed by that
// dictionary's existing speed label so a bundle locale change fails loudly
// instead of leaving the new key missing in one language.
const GLOBAL_LOCALES = [
  ['"stats.dialog.speed":`输出速度（TPS）`,', '"stats.dialog.globalTokens":`全局 Token（全部会话，近 {days} 天）`,'],
  ['"stats.dialog.speed":`Tokens per second (TPS)`,', '"stats.dialog.globalTokens":`Global tokens (all sessions, last {days} days)`,'],
  ['"stats.dialog.speed":`毎秒トークン数（TPS）`,', '"stats.dialog.globalTokens":`グローバル トークン（すべてのセッション、過去 {days} 日）`,'],
  ['"stats.dialog.speed":`Fichas por segundo (TPS)`,', '"stats.dialog.globalTokens":`Tokens globales (todas las sesiones, últimos {days} días)`,'],
  ['"stats.dialog.speed":`Jetons par seconde (TPS)`,', '"stats.dialog.globalTokens":`Jetons globaux (toutes les sessions, {days} derniers jours)`,'],
  ['"stats.dialog.speed":`Token pro Sekunde (TPS)`,', '"stats.dialog.globalTokens":`Globale Token (alle Sitzungen, letzte {days} Tage)`,'],
  ['"stats.dialog.speed":`Токенов в секунду (TPS)`,', '"stats.dialog.globalTokens":`Глобальные токены (все сессии, за последние {days} дн.)`,'],
  ['"stats.dialog.speed":`Tokens por segundo (TPS)`,', '"stats.dialog.globalTokens":`Tokens globais (todas as sessões, últimos {days} dias)`,'],
]

function patchGlobalTokens(source) {
  let next = source
  if (!next.includes(GLOBAL_ROW)) {
    next = replaceOnce(next, GLOBAL_ANCHOR_FROM, GLOBAL_ANCHOR_TO, 'global token row in session usage dialog')
  }
  const present = next.split('"stats.dialog.globalTokens":').length - 1
  if (present === GLOBAL_LOCALES.length) return next
  if (present !== 0) throw new Error(`DSH runtime metrics patch: partially applied locale entries (${present}/${GLOBAL_LOCALES.length})`)
  for (const [speed, globalEntry] of GLOBAL_LOCALES) {
    next = replaceOnce(next, speed, speed + globalEntry, 'global token locale entry')
  }
  return next
}

/**
 * Session-dialog reasoning span on the output-token row. Runs after the
 * global-token row above, whose anchor is this row's pristine tail; the
 * row text it searches for is unchanged by that insertion.
 */
function patchSessionUsageRow(source) {
  const marker = '"data-session-stats-usage"'
  const start = source.indexOf(marker)
  if (start < 0) throw new Error('DSH runtime metrics patch: session usage marker missing')
  const scoped = source.slice(start, start + 3000)
  const to = '__cmcRuntimeMetrics.renderSessionOutputCell(react_jsx_runtime,usage,t,exactCount)'
  if (scoped.includes('renderSessionOutputCell') || scoped.includes('t(`message.turnUsage.reasoning`,{tokens:exactCount(usage.reasoningTokens,t)})')) {
    return source
  }
  const from = '(0,react_jsx_runtime.jsx)(`dd`,{children:exactCount(usage.outputTokens,t)})'
  const at = scoped.indexOf(from)
  if (at < 0) throw new Error('DSH runtime metrics patch: session output token row changed')
  const absolute = start + at
  return source.slice(0, absolute) + to + source.slice(absolute + from.length)
}

/**
 * The pinned bundle may carry no reasoning span on the per-turn output
 * row at all; add the guarded call first so the reasoning hunk (or its
 * skip, when already present) applies uniformly.
 */
function ensureReasoningRow(source) {
  if (source.includes(REASONING_TO) || source.includes(REASONING_FROM)) return source
  const plain = '(0,react_jsx_runtime.jsxs)(`dd`,{children:[formatExactCount(usage.outputTokens,t)]})'
  const details = '(0,react_jsx_runtime.jsxs)(`dd`,{children:[formatExactCount(usage.outputTokens,t),' + REASONING_TO + ']})'
  return replaceOnce(source, plain, details, 'reasoning token row (fresh pin)')
}

function patchChat(source) {
  let next = injectRuntimeMetrics(source, ['function formatTokens(value,t){', 'function formatTokens(value, t) {'], 'chat runtime metrics module')
  next = patchGlobalTokens(applyHunks(ensureReasoningRow(next), CHAT_HUNKS, CHAT_MODULE))
  return patchSessionUsageRow(next)
}

// --- tool bundle ------------------------------------------------------------------

const TOOL_HUNKS = [
  {
    label: 'tool variant lookup canonicalizes gateway tool names',
    from: 'function classifyTool(toolName){return TOOL_VARIANTS[toolName]??`others`}',
    to: 'function classifyTool(toolName){return TOOL_VARIANTS[__cmcRuntimeMetrics.canonicalToolName(toolName)]??`others`}',
  },
  {
    label: 'tool row state recognizes interim running results',
    from: 'const state=!done?block.phase===`preparing`?`preparing`:`running`:block.error?.code===`interrupted`?`stopped`:block.isError||stopped?`error`:`ok`;',
    to: 'const state=__cmcRuntimeMetrics.toolRowState(block,done,stopped);',
  },
  {
    label: 'folded rows never show the error line (error details stay in the expanded body)',
    from: 'const errorSummary=state===`error`&&output!==null?firstLine(output):null;',
    to: 'const errorSummary=null;',
  },
  {
    label: 'generic tool card passes its call id to the row',
    from: '(0,react_jsx_runtime.jsx)(ToolRow,{fileContextMenuProps:model.filePath===void 0?void 0:getFileTriggerProps(model.filePath),',
    to: '(0,react_jsx_runtime.jsx)(ToolRow,{callId:block.callId,fileContextMenuProps:model.filePath===void 0?void 0:getFileTriggerProps(model.filePath),',
  },
  {
    label: 'tool row accepts a call id for on-demand details',
    from: 'function ToolRow({t,variant,toolName,icon,title,summary,',
    to: 'function ToolRow({t,variant,toolName,callId,icon,title,summary,',
  },
  {
    label: 'tool row fetches details when a detail-less card expands',
    from: 'const{expanded,toggle:toggleExpand}=useDisclosure();const terminalLabels=(0,react.useMemo)(()=>terminalBlockLabels(t),[t]);',
    to: 'const{expanded,toggle:toggleExpand}=useDisclosure();const[fetchedDetail,requestDetail]=__cmcRuntimeMetrics.useToolDetail(react,()=>({expanded,callId,bodyRaw,output,diff}));const terminalLabels=(0,react.useMemo)(()=>terminalBlockLabels(t),[t]);',
  },
  {
    label: 'tool row renders fetched diffs through the diff card',
    from: 'const diffBody=diff??null;const readBody=read??null;',
    to: 'const diffBody=__cmcRuntimeMetrics.toolDiffBody(diff,fetchedDetail);const readBody=read??null;',
  },
  {
    label: 'tool row renders fetched arguments and output',
    from: 'const inputRaw=bodyRaw??null;const outputText=output??null;',
    to: 'const inputRaw=__cmcRuntimeMetrics.toolInputRaw(bodyRaw,fetchedDetail);const outputText=output??fetchedDetail?.output??null;',
  },
  {
    label: 'tool row toggle requests details on open',
    from: 'icon,title,running,open,expandable,expandOnRowClick:true,keepContentWhenOpen:true,onToggle:toggleExpand,',
    to: 'icon,title,running,open,expandable,expandOnRowClick:true,keepContentWhenOpen:true,onToggle:()=>{requestDetail();toggleExpand();},',
  },
  {
    label: 'tool row click requests details even when not yet expandable',
    from: '(0,react_jsx_runtime.jsxs)(`div`,{className:ToolRow_module_css_default.root,"data-inspect-scope":true,"data-variant":variant,"data-tool":toolName,',
    to: '(0,react_jsx_runtime.jsxs)(`div`,{className:ToolRow_module_css_default.root,"data-inspect-scope":true,onClick:()=>requestDetail(),"data-variant":variant,"data-tool":toolName,',
  },
  {
    label: 'bash row fetches details into its model on open',
    from: 'const model=(0,react.useMemo)(()=>toolRowModel(toolName,block),[toolName,block]);const cwd=useSessions(list=>list.byId[sessionId]?.cwd);const terminalModel=(0,react.useMemo)(()=>terminalCardModel(block,cwd),[block,cwd]);',
    to: 'const baseModel=(0,react.useMemo)(()=>toolRowModel(toolName,block),[toolName,block]);const[fetchedDetail,requestDetail]=__cmcRuntimeMetrics.useToolDetail(react,()=>({callId:block.callId,bodyRaw:model.bodyRaw,output:model.output}));const model=__cmcRuntimeMetrics.mergeBashRowModel(baseModel,fetchedDetail);const cwd=useSessions(list=>list.byId[sessionId]?.cwd);const terminalBlock=__cmcRuntimeMetrics.mergeBashTerminalBlock(block,toolName,fetchedDetail);const terminalModel=(0,react.useMemo)(()=>terminalCardModel(terminalBlock,cwd),[terminalBlock,cwd]);',
  },
  {
    label: 'bash row becomes expandable once details arrive',
    from: 'const expandable=terminal!==null||genericBody;',
    to: 'const expandable=terminal!==null||genericBody||!!fetchedDetail?.arguments||!!fetchedDetail?.output;',
  },
  {
    label: 'bash row shows fetched arguments as its input body',
    from: 'open&&genericBody&&model.bodyRaw!==null',
    to: 'open&&(genericBody||!!fetchedDetail?.arguments)&&model.bodyRaw!==null',
  },
  {
    label: 'bash row click requests details even when not yet expandable',
    from: 'icon:BASH_ICON,title:t(model.titleKey),running,open,expandable,expandOnRowClick:true,keepContentWhenOpen:true,onToggle:toggleExpand,',
    to: 'icon:BASH_ICON,title:t(model.titleKey),running,open,expandable,expandOnRowClick:true,keepContentWhenOpen:true,onToggle:()=>{requestDetail();toggleExpand();},',
  },
  {
    label: 'bash row root click requests details even when not yet expandable',
    from: '(0,react_jsx_runtime.jsxs)(`div`,{className:bash_sample_module_css_default.card,"data-inspect-scope":true,',
    to: '(0,react_jsx_runtime.jsxs)(`div`,{className:bash_sample_module_css_default.card,onClick:()=>requestDetail(),"data-inspect-scope":true,',
  },
  {
    label: 'tool title lookup canonicalizes gateway tool names',
    from: 'function toolTitleKey(toolName){return TOOL_TITLE_KEYS[toolName]??VARIANT_TITLE_KEYS[classifyTool(toolName)]}',
    to: 'function toolTitleKey(toolName){return TOOL_TITLE_KEYS[toolName]??TOOL_TITLE_KEYS[__cmcRuntimeMetrics.canonicalToolName(toolName)]??VARIANT_TITLE_KEYS[classifyTool(toolName)]}',
  },
  {
    label: 'folded summary: generic tools show only their name, shell rows show the command',
    from: 'const base=toolName===`apply_patch`||primary.summary!==``||argsRaw===null?primary.summary:argsRaw===``?block.callId:abbreviateHomePath(relativizeToCwd(deriveSummary(variant,argsRaw),cwd),home);const summary=[titleKey===`tool.title.generic`?toolName:``,base].filter(Boolean).join(` · `);',
    to: 'const summary=__cmcRuntimeMetrics.toolRowSummary({toolName,variant,titleKey,primarySummary:primary.summary,argsRaw,done,resultText:done?singleResultText(block):void 0,locale:typeof document!==`undefined`?document.documentElement.lang:void 0,formatPath:text=>abbreviateHomePath(relativizeToCwd(text,cwd),home)});',
  },
  {
    label: 'bash row folded summary shows the command, not its description',
    from: 'const normalSummary=terminal?.description??model.summary;',
    to: 'const normalSummary=__cmcRuntimeMetrics.bashNormalSummary(terminalModel,terminal?.description,model.summary);',
  },
  {
    label: 'bash row settlement line never replaces the executed command',
    from: 'const settlementLine=exitLabel!==null?null:state===`error`?model.errorSummary??normalSummary:state===`stopped`?t(`bash.stopped`):null;',
    to: 'const settlementLine=__cmcRuntimeMetrics.bashSettlementLine({exitLabel,state,normalSummary,errorSummary:model.errorSummary,stoppedLabel:t(`bash.stopped`)});',
  },
  {
    label: 'stopped bash row expands to its output through the generic body',
    from: 'const genericBody=terminal===null&&(model.state===`error`||isSettledPersistentShellCall(block)||isSpilledShellCall(block)||background)&&(model.bodyRaw!==null||model.output!==null);',
    to: 'const genericBody=terminal===null&&(model.state===`error`||model.state===`stopped`||isSettledPersistentShellCall(block)||isSpilledShellCall(block)||background)&&(model.bodyRaw!==null||model.output!==null);',
  },
  {
    label: 'bash row separator only when a summary follows',
    from: '(0,react_jsx_runtime.jsx)(`span`,{className:bash_sample_module_css_default.sep,"data-shimmer-decoration":true,"aria-hidden":true}),',
    to: '(settlementLine??normalSummary)!==``&&(0,react_jsx_runtime.jsx)(`span`,{className:bash_sample_module_css_default.sep,"data-shimmer-decoration":true,"aria-hidden":true}),',
  },
  {
    label: 'collapsed summary guard ignores whitespace-only text',
    from: '()=>summaryText!==``&&',
    to: '()=>summaryText.trim()!==``&&',
  },
  {
    label: 'patch summary falls back to the argument path target',
    whenPresent: 'function patchSummary(',
    from: '});const summary=targets.map(target=>target.from===void 0?target.label:`${target.from}${FILE_TARGET_MOVE}${target.label}`).join(`, `);const only=operations.length===1?operations[0]:void 0;',
    to: '});__cmcRuntimeMetrics.appendPatchFallbackTarget(targets,args,display);const summary=targets.map(target=>target.from===void 0?target.label:`${target.from}${FILE_TARGET_MOVE}${target.label}`).join(`, `);const only=operations.length===1?operations[0]:void 0;',
  },
  {
    label: 'patch summary single fallback target is openable',
    whenPresent: 'function patchSummary(',
    from: 'filePath:only?.kind===`add`||only?.kind===`update`&&only.moveTo===void 0?only.path:void 0',
    to: 'filePath:only?.kind===`add`||only?.kind===`update`&&only.moveTo===void 0?only.path:targets.length===1?targets[0].filePath:void 0',
  },
  {
    label: 'multi-file target link shows the full path on hover',
    whenPresent: 'fileTargetLink',
    from: 'className:ToolRow_module_css_default.fileTargetLink,...contextMenuProps,',
    to: 'className:ToolRow_module_css_default.fileTargetLink,title:path,...contextMenuProps,',
  },
  {
    label: 'file summary link shows the full path on hover',
    from: 'className:ToolRow_module_css_default.fileLink,...fileContextMenuProps,onClick:openFile,',
    to: 'className:ToolRow_module_css_default.fileLink,title:filePath,...fileContextMenuProps,onClick:openFile,',
  },
  {
    label: 'plain summary span shows the full file path on hover',
    from: '(0,react_jsx_runtime.jsx)(`span`,{className:clsx(ToolRow_module_css_default.summary,exitLabel===null&&state===`error`&&ToolRow_module_css_default.errorSummary,exitLabel===null&&state===`stopped`&&ToolRow_module_css_default.stoppedSummary),children:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.TextShimmer,{children:summaryText})})',
    to: '(0,react_jsx_runtime.jsx)(`span`,{className:clsx(ToolRow_module_css_default.summary,exitLabel===null&&state===`error`&&ToolRow_module_css_default.errorSummary,exitLabel===null&&state===`stopped`&&ToolRow_module_css_default.stoppedSummary),title:filePath,children:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.TextShimmer,{children:summaryText})})',
  },
  {
    label: 'cross harness and subagent action titles reuse the subagent locale keys',
    from: 'subagent:`tool.title.subagent`,subagent_fork:`tool.title.subagentFork`,',
    to: 'subagent:`tool.title.subagent`,cross_harness_start:`tool.title.subagent`,spawn_agent:`tool.title.subagent`,send_input:`tool.title.sendMessage`,cross_harness_status:`tool.title.subagentStatus`,cross_harness_wait:`tool.title.waitAgent`,cross_harness_followup:`tool.title.sendMessage`,cross_harness_stop:`tool.title.subagentStop`,cross_harness_peer_send:`tool.title.sendMessage`,peer_send:`tool.title.sendMessage`,send_peer_message:`tool.title.sendMessage`,close_agent:`tool.title.subagentClose`,resume_agent:`tool.title.subagentResume`,followup_task:`tool.title.followupTask`,subagent_activity:`tool.title.subagentActivity`,subagent_fork:`tool.title.subagentFork`,',
  },
  {
    label: 'details card model recognizes cross harness start receipts',
    whenPresent: 'function subagentSummary(',
    from: 'function detailsCardModel(block,t,locale){if(!(`kind`in block)||block.isError)return null;const call=parsedToolCall(block);if(call===null)return null;const text=singleResultText(block);if(call.name===`subagent`||call.name===`subagent_fork`)return subagentDetails(call.args,text,block.meta,t);if(text===void 0)return null;',
    to: 'function detailsCardModel(block,t,locale,liveState){if(!(`kind`in block)||block.isError)return null;const call=parsedToolCall(block);if(call===null)return null;const text=singleResultText(block);if(call.name===`subagent`||call.name===`subagent_fork`)return subagentDetails(call.args,text,block.meta,t);if(call.name===`cross_harness_start`)return __cmcRuntimeMetrics.crossHarnessStartDetails(text,t,locale,liveState,detailList,detailBadge);if(text===void 0)return null;',
  },
  {
    label: 'details row summarizes cross harness starts and opens the created child session',
    whenPresent: 'function subagentSummary(',
    from: 'function DetailsRow({toolName,block,cwd,home,openFile,inspect,useDisclosure,t}){const model=toolRowModel(toolName,block,cwd,home);const locale=document.documentElement.lang;const taskSummary=toolName===`subagent`||toolName===`subagent_fork`?subagentSummary(block):void 0;const details=(0,react.useMemo)(()=>{const result=detailsCardModel(block,t,locale);return result!==null&&taskSummary!==void 0?{...result,summary:taskSummary,expandedSummary:taskSummary}:result},[block,t,locale,taskSummary]);',
    to: 'function DetailsRow({toolName,block,cwd,home,openFile,inspect,useDisclosure,t,openChildSubagent}){const model=toolRowModel(toolName,block,cwd,home);const locale=document.documentElement.lang;const{taskSummary,details}=__cmcRuntimeMetrics.useDetailsRow({react,toolName,block,t,locale,openChildSubagent,singleResultText,subagentSummary,detailsCardModel});',
  },
  {
    label: 'tool details renders an optional action button',
    whenPresent: 'function subagentSummary(',
    from: '(0,react_jsx_runtime.jsx)(DetailItem,{item,t,onOpenFile},index))}),model.unchanged!==void 0&&(0,react_jsx_runtime.jsxs)(`details`,{',
    to: '(0,react_jsx_runtime.jsx)(DetailItem,{item,t,onOpenFile},index))}),__cmcRuntimeMetrics.renderDetailsAction(react_jsx_runtime.jsx,model.action,ToolDetails_module_css_default.path),model.unchanged!==void 0&&(0,react_jsx_runtime.jsxs)(`details`,{',
  },
  {
    label: 'cross harness start registers with the details row and its open bridge',
    whenPresent: 'function subagentSummary(',
    from: 'key:`subagent_fork`,locale:CONVERSATION_NS},DetailsRow);yield ctx.slots.register({name:\`tool.call.toolview\`,key:\`list_agents\`,',
    to: 'key:`subagent_fork`,locale:CONVERSATION_NS},DetailsRow);yield ctx.slots.register({name:`tool.call.toolview`,key:`cross_harness_start`,locale:CONVERSATION_NS,inject:__cmcRuntimeMetrics.crossHarnessSlotInject(ctx)},DetailsRow);yield ctx.slots.register({name:`tool.call.toolview`,key:`list_agents`,',
  },
  {
    label: 'generic tool row computes subagent child links for the expanded body',
    from: 'const expandable=state!==`preparing`&&(inputRaw!==null||outputText!==null||card!==null);const open=expanded&&expandable;',
    to: 'const expandable=state!==`preparing`&&(inputRaw!==null||outputText!==null||card!==null);const open=expanded&&expandable;const subagentLinks=open?__cmcRuntimeMetrics.subagentChildLinks({toolName,argsRaw:inputRaw,outputText}):[];',
  },
  {
    label: 'expanded content memo depends on subagent child links',
    from: 'outputText,state]);',
    to: 'outputText,subagentLinks,state]);',
  },
  {
    label: 'expanded generic body lists clickable child sessions',
    from: '),(cardBody!==null||outputText!==null)&&(0,react_jsx_runtime.jsxs)(`div`,{className:ToolRow_module_css_default.ioCard,children:[cardBody!==null&&',
    to: '),(cardBody!==null||outputText!==null)&&(0,react_jsx_runtime.jsxs)(`div`,{className:ToolRow_module_css_default.ioCard,children:[__cmcRuntimeMetrics.renderSubagentChildLinks(react_jsx_runtime,subagentLinks,ToolRow_module_css_default,document.documentElement.lang),cardBody!==null&&',
  },
]

function patchDeriveSummary(source) {
  // The injected module's own deriveSummary sits before classifyTool; the
  // bundle function this replaces is after it.
  const searchFrom = source.indexOf('function classifyTool(')
  if (searchFrom < 0) throw new Error('DSH runtime metrics patch: anchor missing for derive summary')
  const tail = source.slice(searchFrom)
  const starts = ['function deriveSummary(variant,argsRaw){', 'function deriveSummary(variant, argsRaw) {']
  const startMarker = starts.find((candidate) => tail.includes(candidate))
  if (!startMarker) throw new Error('DSH runtime metrics patch: anchor missing for derive summary')
  const replacement = 'function deriveSummary(variant,argsRaw){return __cmcRuntimeMetrics.deriveSummary(variant,argsRaw);}'
  return source.slice(0, searchFrom) + replaceSpan(tail, startMarker, 'const FILE_PATH_KEYS=', replacement, 'derive summary')
}

function patchFilePresentation(source) {
  if (source.includes('const cmcFileInfo=')) return source
  let next = replaceOnce(source, 'const normalSummary=terminalBody?.description??(open?detailsBody?.expandedSummary??summary:summary);',
    'const cmcFileInfo=(0,react.useMemo)(()=>__cmcRuntimeMetrics.filePresentation({toolName,variant,filePath,fileTargets,diffBody,inputRaw,outputText,summary}),[toolName,variant,filePath,fileTargets,diffBody,inputRaw,outputText,summary]);const normalSummary=cmcFileInfo?.label??(variant===`bash`?__cmcRuntimeMetrics.shortCommand(terminalBody?.description??summary):open?detailsBody?.expandedSummary??summary:summary);', 'tool file summary')
  next = replaceOnce(next, 'FileTargetLink,{label:target.label,path:target.filePath', 'FileTargetLink,{label:__cmcRuntimeMetrics.fileLabel(target.filePath),path:target.filePath', 'tool file link')
  return replaceOnce(next, 'icon,title,running,open,expandable,expandOnRowClick:true,keepContentWhenOpen:true,onToggle:()=>{requestDetail();toggleExpand();},collapsedContent,children:expandedContent', 'icon,title,running,open,expandable,expandOnRowClick:true,keepContentWhenOpen:true,onToggle:()=>{requestDetail();toggleExpand();},collapsedContent,children:open&&cmcFileInfo?.image&&imageBody===null&&!settledWithCue?react.createElement(__cmcRuntimeMetrics.ToolImage,{key:cmcFileInfo.image,react,path:cmcFileInfo.image,onOpenFile}):expandedContent', 'inline tool image')
}

function patchTool(source) {
  let next = injectRuntimeMetrics(source, ['function classifyTool(toolName){'], 'tool runtime metrics module')
  next = patchDeriveSummary(next)
  return patchFilePresentation(applyHunks(next, TOOL_HUNKS, TOOL_MODULE))
}

// --- conversation bundle locales ---------------------------------------------------

// Subagent-action title strings for the conversation dictionaries (one
// entry per locale, keyed by that locale's existing subagent title line so
// a dictionary change fails loudly instead of shipping a missing key).
const SUBAGENT_ACTION_LOCALES = [
  ['创建子智能体', ['查询子代理状态', '停止子代理', '关闭子代理', '恢复子代理', '跟进子代理任务', '中断子代理', '子代理活动']],
  ['Create subagent', ['Check subagent status', 'Stop subagent', 'Close subagent', 'Resume subagent', 'Follow up subagent task', 'Interrupt subagent', 'Subagent activity']],
  ['サブエージェントを作成', ['サブエージェントの状態を確認', 'サブエージェントを停止', 'サブエージェントを閉じる', 'サブエージェントを再開', 'サブエージェントタスクをフォローする', 'サブエージェントを中断', 'サブエージェントの活動']],
  ['Crear subagente', ['Comprobar estado del subagente', 'Detener subagente', 'Cerrar subagente', 'Reanudar subagente', 'Seguir la tarea del subagente', 'Interrumpir subagente', 'Actividad del subagente']],
  ['Créer un sous-agent', ["Vérifier l'état du sous-agent", 'Arrêter le sous-agent', 'Fermer le sous-agent', 'Reprendre le sous-agent', 'Suivre la tâche du sous-agent', 'Interrompre le sous-agent', 'Activité du sous-agent']],
  ['Subagent erstellen', ['Subagentenstatus prüfen', 'Subagenten stoppen', 'Subagenten schließen', 'Subagenten fortsetzen', 'Subagentenaufgabe fortsetzen', 'Subagenten unterbrechen', 'Subagentenaktivität']],
  ['Создать субагент', ['Проверить статус субагента', 'Остановить субагента', 'Закрыть субагента', 'Возобновить субагента', 'Продолжить задачу субагента', 'Прервать субагента', 'Активность субагента']],
  ['Criar subagente', ['Verificar status do subagente', 'Parar subagente', 'Fechar subagente', 'Retomar subagente', 'Acompanhar tarefa do subagente', 'Interromper subagente', 'Atividade do subagente']],
]
const SUBAGENT_ACTION_KEYS = ['tool.title.subagentStatus', 'tool.title.subagentStop', 'tool.title.subagentClose', 'tool.title.subagentResume', 'tool.title.followupTask', 'tool.title.interruptAgent', 'tool.title.subagentActivity']
// Insertion groups: each key lands after an already-present anchor line in
// the same locale (the subagent title, then the status/stop/close lines
// inserted by earlier groups), so re-runs and partially applied locales
// resolve by inserting only the missing keys.
const SUBAGENT_ACTION_GROUPS = [
  { anchorKey: 'tool.title.subagent', anchorValueOf: ([anchorValue]) => anchorValue, keyIndexes: [0, 1, 2, 3] },
  { anchorKey: 'tool.title.subagentStatus', anchorValueOf: ([, values]) => values[0], keyIndexes: [4] },
  { anchorKey: 'tool.title.subagentStop', anchorValueOf: ([, values]) => values[1], keyIndexes: [5] },
  { anchorKey: 'tool.title.subagentClose', anchorValueOf: ([, values]) => values[2], keyIndexes: [6] },
]

function patchConversationLocales(source) {
  let next = source
  for (const group of SUBAGENT_ACTION_GROUPS) {
    for (const keyIndex of group.keyIndexes) {
      const key = SUBAGENT_ACTION_KEYS[keyIndex]
      const present = next.split(`"${key}":`).length - 1
      if (present === SUBAGENT_ACTION_LOCALES.length) continue
      if (present !== 0) throw new Error(`DSH runtime metrics patch: partially applied subagent action locale entry ${key} (${present}/${SUBAGENT_ACTION_LOCALES.length})`)
      for (const locale of SUBAGENT_ACTION_LOCALES) {
        const from = `"${group.anchorKey}":\`${group.anchorValueOf(locale)}\`,`
        const to = from + `"${key}":\`${locale[1][keyIndex]}\`,`
        next = replaceOnce(next, from, to, `subagent action locale entry ${key}`)
      }
    }
  }
  return next
}

/**
 * Patch one copied DSH client bundle in place.
 *
 * @param module - scanPackages module record (`{ id, ... }`) or the module id string.
 * @param file - path of the copied `client.js` to rewrite.
 * @returns true when the file was changed, false when already patched or not a patched module.
 */
export function applyRuntimeMetricsPatch(module, file) {
  const id = typeof module === 'string' ? module : module?.id ?? module?.name ?? ''
  if (id && id !== CHAT_MODULE && id !== TOOL_MODULE && id !== CONVERSATION_MODULE) return false
  const source = fs.readFileSync(file, 'utf8')
  if (source.includes(METRICS_MARKER)) {
    if (id !== TOOL_MODULE) return false
    const start = source.indexOf(METRICS_MARKER)
    const end = source.indexOf('function classifyTool(toolName){', start)
    if (end < 0) throw Error('DSH tool runtime anchor missing')
    const updated = patchFilePresentation(source.slice(0, start) + runtimeMetricsBundle() + source.slice(end))
    if (updated === source) return false
    fs.writeFileSync(file, updated)
    return true
  }
  let next
  if (id === CHAT_MODULE || (!id && source.includes('"data-session-stats-usage"'))) {
    next = patchChat(source)
  } else if (id === TOOL_MODULE || (!id && source.includes('function classifyTool(toolName)'))) {
    next = patchTool(source)
  } else if (id === CONVERSATION_MODULE || (!id && source.includes('"tool.title.subagent":'))) {
    next = patchConversationLocales(source)
  } else {
    return false
  }
  if (next === source) return false
  fs.writeFileSync(file, next)
  return true
}
