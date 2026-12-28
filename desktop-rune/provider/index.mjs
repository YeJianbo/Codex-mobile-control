import { attachment, gateway, modelFamily, modelRef, reasoning } from '../gateway.mjs'
import { toolEvents } from '../events.mjs'
import { modelDisplayName, modelProviderName } from '../scope.mjs'

function userText(messages) {
  const message = messages.findLast(m => m.role === 'user')
  if (!message) return ''
  if (typeof message.content === 'string') return message.content
  return message.content.filter(p => p.type === 'text').map(p => p.text).join('\n').trim()
}

export function promptAttachment(part) {
  try {
    if (part?.data instanceof URL) return attachment({ ...part, data: part.data.href })
    if (part?.url instanceof URL) return attachment({ ...part, url: part.url.href })
    return attachment(part)
  } catch (error) {
    const uri = part?.data instanceof URL ? part.data.href
      : part?.url instanceof URL ? part.url.href
        : typeof part?.url === 'string' ? part.url
          : typeof part?.data === 'string' ? part.data : ''
    if (/^https?:\/\//i.test(uri)) throw new Error('无法读取该链接附件，请直接附加文件内容')
    throw error
  }
}

function modelInputs(m) {
  const declared = Array.isArray(m.inputModalities)
    ? m.inputModalities.filter(value => typeof value === 'string')
    : m.supportsImages ? ['text', 'image'] : ['text']
  const input = [...new Set(declared.filter(value => ['text', 'image', 'audio', 'video', 'pdf'].includes(value)))]
  if (!input.includes('text')) input.unshift('text')
  return input
}

function modelVariants(m) {
  const ids = Array.isArray(m.supportedReasoningEfforts)
    ? m.supportedReasoningEfforts.map(entry => typeof entry === 'string' ? entry : entry?.reasoningEffort)
    : []
  return [...new Set(ids.filter(id => typeof id === 'string' && id))].map(id => ({ id }))
}

function modelCost(m) {
  if (Array.isArray(m.cost)) return m.cost
  if (m.cost && typeof m.cost === 'object') return [m.cost]
  return []
}

function modelRegistration(m, packageName, providerID) {
  const id = modelRef(m).id
  const name = modelDisplayName(m, id)
  const input = modelInputs(m)
  const output = Array.isArray(m.outputModalities)
    ? m.outputModalities.filter(value => typeof value === 'string')
    : ['text']
  return {
    id, modelID: id, providerID, name, family: modelFamily(id), type: 'chat', package: packageName,
    capabilities: {
      // CMC harnesses execute their tools inside the gateway. OpenCode must not
      // execute provider-emitted tool calls a second time.
      tools: m.capabilities?.tools === true,
      input,
      output: output.length ? output : ['text'],
    },
    limit: {
      // A reported 0 context blocks OpenCode's context meter entirely, so a
      // missing window falls back to a positive safe default instead.
      context: Number.isFinite(m.contextWindow) && m.contextWindow > 0 ? m.contextWindow : 200000,
      output: Number.isFinite(m.maxOutputTokens) && m.maxOutputTokens > 0 ? m.maxOutputTokens : 0,
    },
    time: { released: 0 },
    cost: modelCost(m),
    status: 'active', enabled: true,
    variants: modelVariants(m),
  }
}

function tokenNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function tokenSnapshot(response) {
  const tokens = response?.tokens
  if (!tokens || typeof tokens !== 'object') return null
  const snapshot = {}
  const fields = {
    input: ['input'],
    cached: ['cached', 'cacheRead'],
    cacheWrite: ['cacheWrite', 'cache_write'],
    output: ['output'],
    reasoning: ['reasoning'],
  }
  for (const [name, keys] of Object.entries(fields)) {
    for (const key of keys) {
      const value = tokenNumber(tokens[key])
      if (value !== undefined) {
        snapshot[name] = value
        break
      }
    }
  }
  return Object.keys(snapshot).length ? snapshot : null
}

async function readUsage(api, threadId, signal) {
  if (!threadId || typeof api.request !== 'function') return null
  try {
    const response = await api.request('/api/usage?threadId=' + encodeURIComponent(threadId) + '&tokensOnly=1', undefined, {}, signal)
    return tokenSnapshot(response)
  } catch {
    return null
  }
}

function usageForTurn(before, after, freshThread) {
  if (!after) return undefined
  if (!freshThread && !before) return undefined
  const baseline = before || {}
  const delta = name => {
    if (after[name] === undefined) return undefined
    const start = baseline[name] ?? 0
    if (after[name] < start) return null
    return after[name] - start
  }
  const input = delta('input')
  const cached = delta('cached')
  const cacheWrite = delta('cacheWrite')
  const output = delta('output')
  const reasoningTokens = delta('reasoning')
  if (input === null || cached === null || cacheWrite === null || output === null || reasoningTokens === null) return undefined
  if (input === undefined && cached === undefined && cacheWrite === undefined && output === undefined && reasoningTokens === undefined) return undefined
  if (![input, cached, cacheWrite, output, reasoningTokens].some(value => value !== undefined && value > 0)) return undefined

  const inputTokens = {}
  if (input !== undefined) {
    inputTokens.total = input
    const cacheRead = cached ?? 0
    const cacheWriteTokens = cacheWrite ?? 0
    inputTokens.noCache = Math.max(0, input - cacheRead - cacheWriteTokens)
  }
  if (cached !== undefined) inputTokens.cacheRead = cached
  if (cacheWrite !== undefined) inputTokens.cacheWrite = cacheWrite

  const outputTokens = {}
  if (output !== undefined) {
    outputTokens.total = output
    outputTokens.text = reasoningTokens === undefined ? output : Math.max(0, output - reasoningTokens)
  }
  if (reasoningTokens !== undefined) outputTokens.reasoning = reasoningTokens

  if (!Object.keys(inputTokens).length && !Object.keys(outputTokens).length) return undefined
  return { inputTokens, outputTokens }
}

function abortReason(signal) {
  return signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error(typeof signal.reason === 'string' && signal.reason ? signal.reason : '操作已取消'), { name: 'AbortError' })
}

function noRetry(error) {
  if (error && typeof error === 'object') {
    try { error.isRetryable = false } catch { /* Keep the original error object primary. */ }
  }
  return error
}

function language(ctx, api, entry, providerID, modelId) {
  if (!entry) throw new Error('模型已不在当前可用列表，请刷新模型列表')
  return {
    specificationVersion: 'v3', provider: providerID, modelId, supportedUrls: {},
    async doGenerate() { throw new Error('仅支持交互式会话调用') },
    async doStream({ prompt, headers, abortSignal }) {
      if (headers?.['x-cmc-kind'] !== 'primary' || !headers['x-cmc-session']) throw new Error('缺少 OpenCode 主会话标识')
      const text = userText(prompt)
      const content = prompt.findLast(m => m.role === 'user')?.content
      const attachments = Array.isArray(content) ? content.filter(p => p.type === 'file').map(promptAttachment) : []
      if (!text && !attachments.length) throw new Error('缺少用户消息')
      const effort = reasoning(entry, headers['x-cmc-effort'])
      if (headers['x-cmc-agent'] === 'plan' && entry.supportsPlanMode === false)
        throw new Error('该助手不支持 Plan 模式')
      const key = ['thread', headers['x-cmc-session'], 'cmc-' + entry.harness].join(':')
      const stored = await ctx.storage.get(key)
      const threadId = typeof stored === 'string' && stored ? stored : undefined
      const freshThread = !threadId
      let boundThreadId = threadId
      const stop = new AbortController()
      const signal = abortSignal ? AbortSignal.any([abortSignal, stop.signal]) : stop.signal
      const stream = new ReadableStream({
        async start(controller) {
          const emit = event => controller.enqueue(event)
          emit({ type: 'stream-start', warnings: [] })
          let textId, count = 0
          function endText() {
            if (textId) emit({ type: 'text-end', id: textId })
            textId = undefined
          }
          const tools = toolEvents((phase, tool) => {
            endText()
            const call = { toolCallId: tool.id, toolName: tool.name, providerExecuted: true }
            if (phase === 'called') emit({ type: 'tool-call', ...call, input: JSON.stringify(tool.input) })
            else emit({ type: 'tool-result', ...call, result: tool.result, isError: phase === 'failed' })
          })
          try {
            const before = freshThread ? {} : await readUsage(api, threadId, signal)
            const canMeasure = freshThread || before !== null
            if (signal.aborted) throw abortReason(signal)
            await api.turn({
              threadId, text, attachments, effort, model: entry.model, projectPath: ctx.location.directory,
              mode: headers['x-cmc-agent'] === 'plan' ? 'plan' : 'default',
              signal, onEvent: tools,
              onThread: async id => {
                boundThreadId = id
                await ctx.storage.set(key, id)
                await api.bindSession(headers['x-cmc-session'], id)
              },
              onText(delta) {
                if (!textId) {
                  textId = 'answer-' + (++count)
                  emit({ type: 'text-start', id: textId })
                }
                emit({ type: 'text-delta', id: textId, delta })
              },
            })
            endText()
            let usage = { inputTokens: {}, outputTokens: {} }
            if (canMeasure) {
              const after = await readUsage(api, boundThreadId, signal)
              const measured = usageForTurn(freshThread ? {} : before, after, freshThread)
              if (measured) usage = measured
            }
            if (signal.aborted) throw abortReason(signal)
            emit({ type: 'finish', finishReason: { unified: 'stop', raw: 'completed' }, usage })
            controller.close()
          } catch (error) {
            try { controller.error(noRetry(error)) } catch { /* The stream may already be cancelled. */ }
          }
        },
        cancel() { stop.abort() },
      })
      return { stream }
    },
  }
}

export async function register(ctx, api) {
  const groups = new Map()
  for (const m of await api.models()) {
    if (!m.harness || !m.model || /(?:embedding|rerank)/i.test(m.model)) continue
    const { providerID, id } = modelRef(m)
    if (!groups.has(providerID)) groups.set(providerID, new Map())
    groups.get(providerID).set(id, m)
  }
  for (const [providerID, entries] of groups) {
    const filter = { providerID }
    const languageModel = id => language(ctx, api, entries.get(id), providerID, id)
    await ctx.aisdk.hook('sdk', event => { event.sdk = { languageModel } }, filter)
    await ctx.aisdk.hook('language', event => { event.language = languageModel(event.model.id) }, filter)
    await ctx.session.hook('model.request', event => {
      event.headers['x-cmc-session'] = event.sessionID
      event.headers['x-cmc-kind'] = event.kind
      event.headers['x-cmc-agent'] = event.agent
      if (event.model.variant) event.headers['x-cmc-effort'] = event.model.variant
    }, filter)
    await ctx.session.hook('title', event => {
      event.result = userText(event.messages).slice(0, 60) || '新会话'
    }, filter)
    await ctx.session.hook('retry', event => { event.decision = { retry: false } }, filter)
  }
  await ctx.provider.transform(editor => {
    for (const { provider } of editor.list()) editor.remove(provider.id)
    for (const [providerID, entries] of groups) {
      const harness = entries.values().next().value.harness
      const name = providerID.startsWith('tencent-cmc-') ? '腾讯混元' : modelProviderName(harness)
      const pkg = 'aisdk:' + providerID
      editor.add({
        info: { id: providerID, name, activation: 'enabled', package: pkg },
        models: [...entries].map(([id, m]) => modelRegistration(m, pkg, providerID)),
      })
    }
  })
}

export default {
  id: 'codex-mobile-control.harness',
  async setup(ctx) { await register(ctx, gateway(ctx.options.harness)) },
}
