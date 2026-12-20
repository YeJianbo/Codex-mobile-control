export const harnesses = new Map([
  ['codex', 'Codex'], ['claude', 'Claude Code'], ['antigravity', 'Antigravity CLI'],
  ['agy-desktop', 'Antigravity Desktop'], ['grok', 'Grok Build'], ['deepseek', 'DeepSeek'],
  ['hermes', 'Hermes'], ['opencode', 'OpenCode'], ['zcode', 'ZCode'], ['pi', 'Pi'],
  ['commandcode', 'Command Code'], ['acp', 'ACP'],
])

export function ownsModel(harness, model, bound = '') {
  if (!model) return false
  if (model.startsWith('antigravity::desktop/')) return harness === 'agy-desktop'
  if (harness === 'antigravity')
    return model.startsWith('antigravity::') && model.startsWith('antigravity::acp/') === bound.startsWith('antigravity::acp/')
  const prefix = model.split('::')[0]
  // A custom Codex relay also has a provider prefix, but is not another harness.
  return model.includes('::') && harnesses.has(prefix) ? prefix === harness : harness === 'codex'
}

export function ownsThread(harness, thread) {
  if (thread.harness) return thread.harness === harness
  const prefix = thread.id.split('-')[0]
  if (prefix === 'antigravity') return false
  return (harnesses.has(prefix) ? prefix : 'codex') === harness
}
