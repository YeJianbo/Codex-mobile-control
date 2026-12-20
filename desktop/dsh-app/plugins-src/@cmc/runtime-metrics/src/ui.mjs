// React hooks and JSX-runtime rendering helpers for DSH client bundles.
// Receives React and react/jsx-runtime from the bundle call site so this
// module stays pure ESM with no top-level external package imports.
import { isZhLocale } from './format.mjs'
import { shouldRequestToolDetail } from './summary.mjs'
import {
  crossHarnessReceiptOf,
  crossHarnessStartBlockStatusSummary,
} from './subagent.mjs'

function renderStatRow({ jsx, jsxs, Fragment }, label, value) {
  return jsxs(Fragment, {
    children: [jsx('dt', { children: label }), jsx('dd', { children: value })],
  })
}

export function renderTtftRow(jsxRuntime, stats, t, formatDuration) {
  if (!(stats.ttftSteps > 0 && typeof stats.ttftMs === 'number')) return false
  return renderStatRow(jsxRuntime, t('stats.dialog.ttft'), formatDuration(stats.ttftMs / stats.ttftSteps, t))
}

export function renderCacheReadRow(jsxRuntime, usage, t, exactCount) {
  if (typeof usage.cacheReadTokens !== 'number') return false
  return renderStatRow(jsxRuntime, t('message.turnUsage.cacheRead'), exactCount(usage.cacheReadTokens, t))
}

export function renderCacheWriteRow(jsxRuntime, usage, t, exactCount) {
  if (typeof usage.cacheWriteTokens !== 'number' || usage.cacheWriteTokens === 0) return false
  return renderStatRow(jsxRuntime, t('message.turnUsage.cacheWrite'), exactCount(usage.cacheWriteTokens, t))
}

export function renderTurnReasoning({ jsx }, usage, t, formatExactCount, className) {
  if (typeof usage.reasoningTokens !== 'number') return false
  return jsx('span', {
    className,
    children: t('message.turnUsage.reasoning', { tokens: formatExactCount(usage.reasoningTokens, t) }),
  })
}

export function renderGlobalUsageRow(jsxRuntime, usage, t, exactCount) {
  const globalUsage = usage.globalUsage
  if (
    typeof globalUsage?.totalTokens !== 'number' ||
    typeof globalUsage?.days !== 'number' ||
    globalUsage.days <= 0 ||
    !Number.isFinite(globalUsage.totalTokens)
  ) {
    return false
  }
  return renderStatRow(
    jsxRuntime,
    t('stats.dialog.globalTokens', { days: globalUsage.days }),
    exactCount(globalUsage.totalTokens, t),
  )
}

export function renderSessionOutputCell({ jsx, jsxs }, usage, t, exactCount) {
  return jsxs('dd', {
    children: [
      usage.reasoningTokens !== void 0 &&
        jsxs('span', {
          children: [t('message.turnUsage.reasoning', { tokens: exactCount(usage.reasoningTokens, t) }), ' '],
        }),
      exactCount(usage.outputTokens, t),
    ],
  })
}


export function ToolImage({react, path, onOpenFile}) {
  const [src, setSrc] = react.useState(null)
  react.useEffect(() => {
    let active = true
    let url
    async function load() {
      try {
        const result = await window.dshChat.previewFileGrant(path)
        if (!active) return
        if (!result?.ok || result.kind !== 'image' || !result.data?.length) {
          setSrc('')
          return
        }
        const ext = path.split('.').pop().toLowerCase()
        const mime = ext === 'jpg' ? 'jpeg' : ext === 'ico' ? 'x-icon' : ext
        url = URL.createObjectURL(new Blob([result.data], {type: 'image/' + mime}))
        setSrc(url)
      } catch { if (active) setSrc('') }
    }
    void load()
    return () => {
      active = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [path])
  const label = path.split(/[\\/]/).pop()
  const body = src ? react.createElement('img', {
    src, alt: label, onError: () => setSrc(''),
    style: {display: 'block', maxWidth: '100%', maxHeight: '52vh', borderRadius: 8, objectFit: 'contain'},
  }) : src === null ? '正在加载图片…' : '无法预览图片'
  return react.createElement(onOpenFile ? 'button' : 'div', {
    type: onOpenFile ? 'button' : undefined, title: label,
    onClick: onOpenFile ? e => { e.stopPropagation(); onOpenFile(path) } : undefined,
    style: {display: 'block', maxWidth: '100%', margin: '6px 0', padding: 0, background: 'none', color: 'inherit', border: 0, cursor: onOpenFile ? 'zoom-in' : 'default'},
  }, body)
}

export function useToolDetail(react, getParams) {
  const [fetchedDetail, setFetchedDetail] = react.useState(null)
  const requestDetail = () => {
    const params = getParams()
    if (!shouldRequestToolDetail({ ...params, fetchedDetail })) return
    const callId = params.callId
    setFetchedDetail({})
    const onResult = (event) => {
      if (event.detail?.callId === callId) {
        window.removeEventListener('cmc:tool-detail-result', onResult)
        setFetchedDetail(event.detail)
      }
    }
    window.addEventListener('cmc:tool-detail-result', onResult)
    setTimeout(() => window.removeEventListener('cmc:tool-detail-result', onResult), 15000)
    window.dispatchEvent(new CustomEvent('cmc:tool-detail', { detail: { callId } }))
  }
  return [fetchedDetail, requestDetail]
}

export function useChildLiveStates(react) {
  const [liveChildStates, setLiveChildStates] = react.useState(() => window.__cmcChildStates || {})
  react.useEffect(() => {
    const onChildState = (event) => {
      const detail = event?.detail || {}
      if (typeof detail.state !== 'string' || detail.state === '') return
      const entry = {
        state: detail.state,
        ...(typeof detail.childId === 'string' && detail.childId !== '' ? { childId: detail.childId } : {}),
      }
      setLiveChildStates((states) => {
        const next = { ...states }
        let changed = false
        for (const key of [detail.taskId, detail.childId]) {
          if (
            typeof key !== 'string' ||
            key === '' ||
            (states[key]?.state === entry.state && states[key]?.childId === entry.childId)
          ) {
            continue
          }
          next[key] = entry
          changed = true
        }
        return changed ? next : states
      })
    }
    window.addEventListener('cmc:child-state', onChildState)
    return () => {
      window.removeEventListener('cmc:child-state', onChildState)
    }
  }, [])
  return liveChildStates
}

export function useDetailsRow({
  react,
  toolName,
  block,
  t,
  locale,
  openChildSubagent,
  singleResultText,
  subagentSummary,
  detailsCardModel,
}) {
  const liveChildStates = useChildLiveStates(react)
  const resultText = 'kind' in block ? singleResultText(block) : void 0
  const startReceipt = toolName === 'cross_harness_start' && 'kind' in block ? crossHarnessReceiptOf(resultText) : null
  const liveEntry =
    startReceipt === null
      ? void 0
      : liveChildStates[startReceipt.taskId] ??
        (startReceipt.childId !== void 0 ? liveChildStates[startReceipt.childId] : void 0)
  const liveState = typeof liveEntry?.state === 'string' ? liveEntry.state : void 0
  const liveChildId = typeof liveEntry?.childId === 'string' ? liveEntry.childId : startReceipt?.childId
  const taskSummary =
    toolName === 'subagent' || toolName === 'subagent_fork'
      ? subagentSummary(block)
      : toolName === 'cross_harness_start'
        ? crossHarnessStartBlockStatusSummary(block, resultText, locale, liveState)
        : void 0
  const details = react.useMemo(() => {
    const result = detailsCardModel(block, t, locale, liveState)
    const base = result !== null && taskSummary !== void 0 ? { ...result, summary: taskSummary, expandedSummary: taskSummary } : result
    if (base === null || toolName !== 'cross_harness_start' || openChildSubagent === void 0) return base
    const receipt = crossHarnessReceiptOf('kind' in block ? singleResultText(block) : void 0)
    if (receipt === null || liveChildId === void 0) return base
    return {
      ...base,
      action: {
        label: isZhLocale(locale) ? '打开子会话' : 'Open child session',
        onClick: () => openChildSubagent(liveChildId, receipt.readOnly ? 'one-shot' : 'continuable'),
      },
    }
  }, [block, t, locale, taskSummary, openChildSubagent, liveState, liveChildId, toolName])
  return { taskSummary, details }
}

export function renderDetailsAction(jsx, action, className) {
  if (action === void 0) return false
  return jsx('div', {
    children: jsx('button', {
      type: 'button',
      className,
      onClick: (event) => {
        event.stopPropagation()
        action.onClick()
      },
      children: action.label,
    }),
  })
}

export function crossHarnessSlotInject(ctx) {
  return (sessionId) => ({
    openChildSubagent: (childId, mode) => {
      let workspace
      try {
        workspace = ctx.get('uiWorkspace')
      } catch {
        workspace = void 0
      }
      workspace ??= ctx.uiWorkspace
      workspace?.openSession({ parentSessionId: sessionId, childSessionId: childId, mode })
    },
  })
}

export function renderSubagentChildLinks({ jsx, jsxs }, subagentLinks, styles, locale) {
  if (!subagentLinks.length) return false
  const lang = locale ?? (typeof document !== 'undefined' ? document.documentElement.lang : '')
  return jsxs('div', {
    className: styles.ioSection,
    children: [
      jsx('span', {
        className: styles.ioLabel,
        children: isZhLocale(lang) ? '子会话' : 'Child session',
      }),
      jsx('span', {
        className: styles.ioText,
        children: subagentLinks.map((link) =>
          jsx(
            'button',
            {
              type: 'button',
              className: styles.inspectButton,
              onClick: (event) => {
                event.stopPropagation()
                const detail = {
                  sessionId: link.childId,
                  ...(link.parentSessionId ? { parentSessionId: link.parentSessionId } : {}),
                  mode: link.mode,
                }
                window.dispatchEvent(new CustomEvent('cmc:open-session', { detail }))
              },
              children: link.label,
            },
            link.childId,
          ),
        ),
      }),
    ],
  })
}
