// OpenCode's own provider, agents, permission checks and task tool stay installed.
export default {
  id: 'cmc.collaboration',
  async setup(ctx) {
    const { endpoint, token } = ctx.options
    async function rpc(body, signal) {
      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const result = await response.json()
      if (!response.ok) throw Error(result.message || '协作服务不可用')
      return result
    }
    await ctx.session.hook('experimental.idle', event => {
      // Scheduling the mirror must never delay OpenCode's idle transition.
      void rpc({ idle: event.sessionID }, AbortSignal.timeout(5000)).catch(() => {})
    })
    const tools = await rpc({}, AbortSignal.timeout(8000))
    await ctx.tool.transform(editor => {
      for (const { name, description, inputSchema } of tools) {
        if (editor.get(name)) continue
        editor.add({
          name, description, input: inputSchema,
          async execute(input, context) {
            const result = await rpc({ name, input, session: context.sessionID }, context.signal)
            const content = result.content.filter(p => p.type === 'text').map(p => p.text).join('\n')
            if (result.isError) throw Error(content)
            return { content }
          },
        })
      }
    })
  },
}
