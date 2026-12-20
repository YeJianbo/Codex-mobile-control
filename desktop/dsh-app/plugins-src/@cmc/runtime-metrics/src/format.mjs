// Display formatting for runtime metrics: Chinese token counts, route
// labels, and the shell-command whitespace rule. Pure functions.

export function isZhLocale(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('zh')
}

/**
 * Compact Chinese pill total: below 10k stays direct, otherwise 万/亿 with
 * the pill's rounded scaling (>=100 whole, else one decimal).
 */
export function formatUsagePillTokens(value) {
  if (value < 1e4) return String(value)
  const scaled = value / (value < 1e8 ? 1e4 : 1e8)
  const rounded = scaled >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10
  return `${rounded}${value < 1e8 ? '万' : '亿'}`
}

/** Drop leading blank lines; the row CSS truncates visually, body stays verbatim. */
export function stripLeadingBlankLines(text) {
  return text.replace(/^(?:[ \t]*\r?\n)+/, '')
}

/**
 * Per-turn route label: unpack `["provider","model"]` ids, strip the
 * harness `::` namespace and a duplicated provider prefix, hide the
 * placeholder provider "gateway", and de-duplicate.
 */
export function routeLabel(routes) {
  const labels = (routes ?? []).map((route) => {
    const modelText = typeof route?.model === 'string' ? route.model : ''
    const pair = /^\["([^"]+)","(.+)"\]$/.exec(modelText)
    const provider = route?.provider || pair?.[1] || ''
    let model = pair?.[2] ?? modelText
    const namespace = model.indexOf('::')
    if (namespace > 0) model = model.slice(namespace + 2)
    if (provider && model.startsWith(provider + '/')) model = model.slice(provider.length + 1)
    return provider && provider !== 'gateway' && model ? `${provider}/${model}` : model
  })
  return [...new Set(labels.filter(Boolean))].join(', ')
}

export function usagePillLabel(total, t, formatTokens) {
  return t('message.turnUsage.input') === '未缓存输入'
    ? `${formatUsagePillTokens(total)} token`
    : t('message.turnUsage.count', { count: formatTokens(total, t) })
}

export function billedInputTokens(usage) {
  return (usage.uncachedInputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
}

export function cacheHitPercent(usage, denominator, formatCacheHitPercent) {
  return typeof usage.cacheReadTokens === 'number' ? formatCacheHitPercent(usage.cacheReadTokens, denominator) : null
}

export function measuredDecodeSpeed(stats, t, decodeSpeed) {
  return stats.decodeMs > 0 && stats.decodeTokens > 0 ? decodeSpeed(stats, t) : null
}

export function hasSessionUsagePill(usage, computeBilledInput = billedInputTokens) {
  if (
    usage === void 0 ||
    typeof usage.uncachedInputTokens !== 'number' ||
    typeof usage.cacheReadTokens !== 'number' ||
    typeof usage.outputTokens !== 'number' ||
    !Number.isFinite(usage.uncachedInputTokens + usage.cacheReadTokens + usage.outputTokens)
  ) {
    return false
  }
  return !(computeBilledInput(usage) === 0 && usage.outputTokens === 0)
}
