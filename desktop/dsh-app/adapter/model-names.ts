/** Harness labels and Web/Android-parity model display names. */

const HARNESS_LABELS: Record<string, string> = { codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity Cli', 'agy-desktop': 'Antigravity', grok: 'Grok Build', deepseek: 'DeepSeek Harness', hermes: 'Hermes', opencode: 'OpenCode', zcode: 'ZCode', pi: 'Pi', commandcode: 'Command Code', acp: '自定义 ACP' }
const harnessLabel = (id: string): string => HARNESS_LABELS[id] || id
// Web/Android parity model naming (server/public/model-identity.js +
// Android NativeModelIdentity): strip harness/provider prefixes and
// surface suffixes, keep full names for unrecognized families.
const MODEL_OWN_BRANDS: Record<string, string> = {codex: 'gpt', claude: 'claude', antigravity: 'gemini', 'agy-desktop': 'gemini', grok: 'grok', deepseek: 'deepseek', hermes: 'hermes'}
const MODEL_BRAND_PREFIX = /^(gpt|claude|gemini|grok|deepseek|qwen)(?=[-\s]|\d|[vr]\d)/i
const MODEL_FAMILY_PREFIX = /^(opus|sonnet|haiku|hermes|llama|kimi|glm|mistral)(?=[-\s]|\d|$)/i
const MODEL_WORDS = /\b(gpt|claude|gemini|grok|deepseek|qwen|astra|sol|luna|codex|spark|pro|mini|nano|turbo|opus|sonnet|haiku|flash|next|thinking|chat|coder|free|preview|instruct|hermes|llama|kimi|mistral)\b/gi
const MODEL_WORD_LABELS: Record<string, string> = {gpt: 'GPT', deepseek: 'DeepSeek'}
function compactModelName(label: string, harness = ''): string {
  let name = label.trim()
  const namespace = name.split('::')[0]
  if (name.includes('::') && Object.hasOwn(HARNESS_LABELS, namespace)) name = name.slice(namespace.length + 2).trim()
  const branded = MODEL_BRAND_PREFIX.exec(name)
  if (!branded && !MODEL_FAMILY_PREFIX.test(name)) return name
  if (branded && branded[1].toLowerCase() === MODEL_OWN_BRANDS[harness]) name = name.slice(branded[0].length).replace(/^[\s-]+/, '')
  return name.replaceAll('-', ' ').replace(/\s+/g, ' ').replace(MODEL_WORDS, (w) => MODEL_WORD_LABELS[w.toLowerCase()] || w[0].toUpperCase() + w.slice(1).toLowerCase()).replace(/(?<=\S)\[/g, ' [')
}
function modelDisplayNameFor(entry: any, provider: string): string {
  const raw = String(entry?.model || '')
  const rawName = raw.includes('::') ? raw.slice(raw.indexOf('::') + 2) : raw
  let label = String(entry?.shortName || entry?.displayName || entry?.label || rawName).trim()
  for (const suffix of [' · 桌面端', ' · ACP']) if (label.endsWith(suffix)) label = label.slice(0, -suffix.length).trim()
  const titles = new Set([harnessLabel(provider) + ' · ', provider + ' · ', harnessLabel(provider).replace(/ Cli$/, '') + ' · '])
  for (const title of titles) if (label.startsWith(title)) label = label.slice(title.length).trim()
  const idProvider = rawName.includes('/') && !rawName.startsWith('["') ? (rawName.split('/')[0].split('::').pop() || '') : ''
  for (const p of new Set([entry?.providerName, entry?.providerId, idProvider].filter(Boolean).map(String))) {
    for (const separator of [' / ', '/', ': ', ' · ']) {
      const prefix = p + separator
      if (label.toLowerCase().startsWith(prefix.toLowerCase())) label = label.slice(prefix.length).trim()
    }
  }
  return compactModelName(label, provider) || label
}

export { HARNESS_LABELS, harnessLabel, compactModelName, modelDisplayNameFor }
