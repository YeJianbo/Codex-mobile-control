import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const require = createRequire(new URL('../server/package.json', import.meta.url))
const allowed = new Set(['huddle_me', 'discover_agents', 'cross_harness_peer_send', 'cross_harness_peer_history',
  'cross_harness_models', 'cross_harness_start', 'cross_harness_list', 'cross_harness_status',
  'cross_harness_followup', 'cross_harness_answer', 'cross_harness_stop', 'cross_harness_steer'])

export async function collaborationTools() {
  const { createCrossHarnessMcpServer } = await import('../server/scripts/cross-harness-mcp.mjs')
  const { Client } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client/index.js')))
  const { InMemoryTransport } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/inMemory.js')))
  const server = createCrossHarnessMcpServer({ panel: false, env: {} })
  const client = new Client({ name: 'rune-opencode', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  await client.connect(b)
  const tools = (await client.listTools()).tools.filter(t => allowed.has(t.name))
    .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
  return {
    tools,
    call(threadId, name, input) {
      if (!allowed.has(name)) throw Error('未知协作工具')
      return client.callTool({ name, arguments: input, _meta: { threadId } })
    },
    async close() { await client.close(); await server.close() },
  }
}

export const nativeId = id => typeof id === 'string' && /^ses_(?!cmc)[\w-]{1,120}$/.test(id)

export function nativeCollaboration(api, readNative) {
  const timers = new Map(), writes = new Map()
  let tools
  const info = async id => {
    if (!nativeId(id)) throw Error('无效的 OpenCode 会话')
    const { data } = await readNative('/api/session/' + id)
    if (data?.id !== id) throw Error('找不到原生会话')
    return data
  }
  async function mirror(id, history = false) {
    const row = await info(id)
    if (row.parentID && history) return
    if (row.parentID) throw Error('原生子代理不能发起跨助手协作')
    const bound = await api.threadForNativeSession(id)
    if (bound && (!history || !bound.startsWith('opencode-native-'))) return bound
    if (!row.model?.providerID || !row.model?.id) throw Error('请先为 OpenCode 会话选择模型')
    const messages = []
    if (history) {
      const page = await readNative('/api/session/' + id + '/message?limit=60&order=desc')
      for (const m of page.data.slice().reverse()) {
        const text = m.type === 'user' ? m.text : m.type === 'assistant' && m.time.completed
          ? m.content?.filter(c => c.type === 'text').map(c => c.text).join('\n') : ''
        if (text) messages.push({ id: m.id, role: m.type, text, createdAt: m.time.created })
      }
    }
    const { threadId } = await api.request('/api/opencode/native-session', {
      sessionId: id, title: (row.title || messages.find(m => m.role === 'user')?.text || 'OpenCode').slice(0, 100),
      projectPath: row.location.directory, model: 'opencode::' + row.model.providerID + '/' + row.model.id, messages,
    }, {}, AbortSignal.timeout(8000))
    if (!bound) await api.bindSession(id, threadId)
    return threadId
  }
  function sync(id, history = false) {
    const work = (writes.get(id) || Promise.resolve()).catch(() => {}).then(() => mirror(id, history))
    writes.set(id, work)
    return work.finally(() => { if (writes.get(id) === work) writes.delete(id) })
  }
  return {
    info, sync,
    async invoke({ session, name, input, idle }) {
      if (nativeId(idle)) {
        this.schedule(idle)
        return { ok: true }
      }
      const mcp = await (tools ??= collaborationTools())
      if (!name) return mcp.tools
      return mcp.call(await sync(session), name, input)
    },
    schedule(id) {
      clearTimeout(timers.get(id))
      timers.set(id, setTimeout(() => {
        timers.delete(id)
        sync(id, true).catch(error => console.warn('OpenCode 同步:', error.message))
      }, 300))
    },
    close() {
      for (const timer of timers.values()) clearTimeout(timer)
      void tools?.then(mcp => mcp.close()).catch(() => {})
    },
  }
}
