/**
 * Minimal, truthful settings/describe + mutate surface for the gateway
 * adapter.
 *
 * Why this exists: DSH's settings shell (trigger, panel, Ctrl+, shortcut,
 * General section) registers only while the global access grant
 * 'settings/describe' is present, and every settings consumer derives
 * from the describe mirror this payload feeds. The preview welcome
 * notice additionally persists its acknowledgement through
 * settings/mutate on the 'ui-settings-general' namespace; without a
 * writable path for exactly that field the notice cannot be dismissed.
 *
 * Served surface (deliberately narrow):
 * - describe() returns the mirror view {writable, hasDocument,
 *   namespaces}. Served namespaces are 'ui-settings-general' (welcome
 *   acknowledgement) plus the renderer-local preference namespaces in
 *   LOCAL_SETTINGS_SPECS ('ui-chat', 'ui-theme', 'locale',
 *   'ui-settings'), whose consumers are renderer plugins in this
 *   deployment, so a describe/mutate round-trip here really applies.
 *   Every Host-executed namespace stays absent (forms depending on it
 *   report unavailable instead of showing fabricated config). In
 *   particular 'llm-pi-ai'/'llm-deepseek' (provider profiles) are NOT
 *   served: model configuration is edited in the real local-console
 *   page (#modelAccounts) via the management bridge, so the native
 *   models surface must stay absent rather than show a second, unwired
 *   form.
 * - mutate() accepts validated set/unset ops on the served namespaces
 *   only, with expected-revision conflict detection; the answer is the
 *   updated namespace view, which the mirror folds in. The adapter
 *   persists user values through the shell settings-store IPC (one JSON
 *   file in the per-install userData dir) before answering success, so
 *   choices survive restarts of the same install — including across
 *   the preview server's temporary ports, which per-origin
 *   localStorage does not. The legacy ui-notice IPC remains as the
 *   welcome field's first-read fallback during migration.
 * - Namespace view shape mirrors the upstream host
 *   (.tmp/dsh-fork/src/packages/api/settings-controller):
 *   {ns, schema, value, autoGenerate, applies:'live', revision, secrets,
 *   base, user}. `schema:{}` is the empty Schemastery envelope the
 *   upstream fixtures use; decode validates value against it.
 *
 * Wiring for the adapter worker:
 * - SETTINGS_GLOBAL_ACTIONS already rides its global access grant;
 * - rpc 'settings/describe' -> ok(describeSettings(value, revision));
 * - rpc 'settings/mutate' -> mutateUiSettingsGeneral(...) semantics:
 *   validate ns/ops/revision, persist via ui-notice IPC first, then ok()
 *   the updated namespace view; any other namespace/field/op fails.
 */

export const SETTINGS_GLOBAL_ACTIONS = ['settings/describe'] as const

export const UI_SETTINGS_GENERAL_NS = 'ui-settings-general'
export const WELCOME_NOTICE_FIELD = 'welcomeNoticeVersion'

export interface SettingsNamespaceView {
  ns: string
  schema: unknown
  value: Record<string, unknown>
  autoGenerate: boolean
  applies: 'live'
  revision: number
  secrets: unknown[]
  base: Record<string, unknown>
  user: Record<string, unknown>
}

export interface SettingsDescribeView {
  writable: boolean
  hasDocument: boolean
  namespaces: SettingsNamespaceView[]
}

export type UiSettingsGeneralValue = {welcomeNoticeVersion?: string}

/**
 * Chat display preferences (upstream `ui-chat` namespace). Serving it here
 * is what feeds TranscriptViewPolicy: without the namespace the client
 * falls back to foldedReplies='all', so every intermediate assistant reply
 * stayed visible after its turn folded — only tools collapsed. This
 * deployment aligns with the Codex presentation: a completed turn keeps
 * only its final answer visible and folds intermediate progress replies
 * into the process disclosure. Base carries that default; a saved user
 * choice (Settings rows) overrides it.
 */
export const UI_CHAT_NS = 'ui-chat'

export type UiChatValue = {
  transcriptView?: string
  collapseTiming?: string
  foldedReplies?: string
  linkOpening?: string
  performanceUsage?: string
}

export const UI_CHAT_BASE: Required<UiChatValue> = {
  transcriptView: 'standard',
  collapseTiming: 'completion',
  foldedReplies: 'final',
  linkOpening: 'sidebar',
  performanceUsage: 'detailed',
}

export const UI_CHAT_ALLOWED: Record<keyof UiChatValue, readonly string[]> = {
  transcriptView: ['compact', 'standard', 'detailed', 'verbose', 'normal', 'expanded'],
  collapseTiming: ['completion', 'next-input'],
  foldedReplies: ['all', 'final'],
  linkOpening: ['sidebar', 'new-tab'],
  performanceUsage: ['compact', 'detailed'],
}

export function sanitizeUiChatValue(raw: unknown): UiChatValue {
  const out: UiChatValue = {}
  if (!raw || typeof raw !== 'object') return out
  for (const field of Object.keys(UI_CHAT_ALLOWED) as (keyof UiChatValue)[]) {
    const v = (raw as Record<string, unknown>)[field]
    if (typeof v === 'string' && (UI_CHAT_ALLOWED[field] as readonly string[]).includes(v)) out[field] = v
  }
  return out
}

/** The one namespace view this deployment actually serves. */
export function uiSettingsGeneralView(value: UiSettingsGeneralValue, revision: number): SettingsNamespaceView {
  const user: Record<string, unknown> = {...value}
  return {
    ns: UI_SETTINGS_GENERAL_NS,
    // Serialized Schemastery object schema for {welcomeNoticeVersion?: string}:
    // the mirror decodes value by validating against this envelope.
    schema: {type: 'object', dict: {welcomeNoticeVersion: {type: 'string'}}},
    value: {...user},
    autoGenerate: true,
    applies: 'live',
    revision,
    secrets: [],
    base: {},
    user,
  }
}

export function uiChatView(userValue: UiChatValue = {}, revision = 0): SettingsNamespaceView {
  const user: Record<string, unknown> = {...sanitizeUiChatValue(userValue)}
  return {
    ns: UI_CHAT_NS,
    schema: {type: 'object', dict: {transcriptView: {type: 'string'}, collapseTiming: {type: 'string'}, foldedReplies: {type: 'string'}, linkOpening: {type: 'string'}, performanceUsage: {type: 'string'}}},
    value: {...UI_CHAT_BASE, ...user},
    autoGenerate: true,
    applies: 'live',
    revision,
    secrets: [],
    base: {...UI_CHAT_BASE},
    user,
  }
}

export function describeSettings(value: UiSettingsGeneralValue = {}, revision = 0, chatValue: UiChatValue = {}, chatRevision = 0, includeChat = true): SettingsDescribeView {
  // Native DeepSeek scope keeps the host's own settings surface untouched:
  // the ui-chat default below is a gateway/local-scope presentation
  // alignment only, never an override of native user choices.
  const namespaces = includeChat
    ? [uiSettingsGeneralView(value, revision), uiChatView(chatValue, chatRevision)]
    : [uiSettingsGeneralView(value, revision)]
  return {writable: true, hasDocument: false, namespaces}
}

/**
 * Renderer-local preference namespaces beyond chat. Each is consumed by a
 * renderer plugin in this deployment (theme, locale, developer-tool gate),
 * so serving the namespace here is what applies it: the client form writes
 * through settings/mutate, the mirror folds the answer back, and the
 * owning runtime re-reads its snapshot live. Field names, enums, ranges
 * and defaults mirror the upstream client schemas (dsh-client-ui-theme
 * ThemeSettingsFields, dsh-client-locale LocaleSettingsFields,
 * dsh-client-ui-settings DeveloperToolsSettingsFields). Host-executed
 * namespaces (agent-loop, shell sandboxes, subagent limits, web search,
 * session-log upload, llm-* provider profiles, account onboarding) are
 * deliberately NOT listed: their consumers run on the DSH Host or the
 * gateway, so a local store would fake a save that nothing applies. Their
 * settings pages stay hidden/unavailable (whileServed gating) until a
 * real backend route exists.
 */
export const UI_THEME_NS = 'ui-theme'
export const LOCALE_NS = 'locale'
export const UI_SETTINGS_NS = 'ui-settings'

export type UiThemeValue = {
  preference?: string
  fontSize?: number
  codeFontSize?: number
  terminalFontSize?: number
  textFontFamily?: string
  codeFontFamily?: string
  terminalFontFamily?: string
}

export type LocaleValue = {preference?: string}
export type UiSettingsValue = {enabled?: boolean}

export interface SettingsFieldSpec {
  type: 'enum' | 'string' | 'boolean' | 'int' | 'locale'
  values?: readonly string[]
  min?: number
  max?: number
  maxLength?: number
}

export interface SettingsNsSpec {
  fields: Record<string, SettingsFieldSpec>
  base: Record<string, unknown>
  schema: unknown
}

const LOCALE_ID_PATTERN = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u

function objectSchema(dict: Record<string, string>): unknown {
  const entries: Record<string, unknown> = {}
  for (const [field, type] of Object.entries(dict)) entries[field] = {type}
  return {type: 'object', dict: entries}
}

export const LOCAL_SETTINGS_SPECS: Record<string, SettingsNsSpec> = {
  [UI_CHAT_NS]: {
    fields: {
      transcriptView: {type: 'enum', values: UI_CHAT_ALLOWED.transcriptView},
      collapseTiming: {type: 'enum', values: UI_CHAT_ALLOWED.collapseTiming},
      foldedReplies: {type: 'enum', values: UI_CHAT_ALLOWED.foldedReplies},
      linkOpening: {type: 'enum', values: UI_CHAT_ALLOWED.linkOpening},
      performanceUsage: {type: 'enum', values: UI_CHAT_ALLOWED.performanceUsage},
    },
    base: {...UI_CHAT_BASE},
    schema: objectSchema({transcriptView: 'string', collapseTiming: 'string', foldedReplies: 'string', linkOpening: 'string', performanceUsage: 'string'}),
  },
  [UI_THEME_NS]: {
    fields: {
      preference: {type: 'enum', values: ['light', 'dark', 'system']},
      fontSize: {type: 'int', min: 10, max: 22},
      codeFontSize: {type: 'int', min: 10, max: 16},
      terminalFontSize: {type: 'int', min: 10, max: 20},
      textFontFamily: {type: 'string', maxLength: 500},
      codeFontFamily: {type: 'string', maxLength: 500},
      terminalFontFamily: {type: 'string', maxLength: 500},
    },
    base: {preference: 'system', fontSize: 14, codeFontSize: 11, terminalFontSize: 13, textFontFamily: '', codeFontFamily: '', terminalFontFamily: ''},
    schema: objectSchema({preference: 'string', fontSize: 'number', codeFontSize: 'number', terminalFontSize: 'number', textFontFamily: 'string', codeFontFamily: 'string', terminalFontFamily: 'string'}),
  },
  [LOCALE_NS]: {
    fields: {preference: {type: 'locale'}},
    base: {},
    schema: objectSchema({preference: 'string'}),
  },
  [UI_SETTINGS_NS]: {
    fields: {enabled: {type: 'boolean'}},
    base: {enabled: true},
    schema: objectSchema({enabled: 'boolean'}),
  },
}

export function isValidSettingsFieldValue(spec: SettingsFieldSpec, value: unknown): boolean {
  switch (spec.type) {
    case 'enum': return typeof value === 'string' && !!spec.values?.includes(value)
    case 'string': return typeof value === 'string' && value.length <= (spec.maxLength ?? 200)
    case 'boolean': return typeof value === 'boolean'
    case 'int': return typeof value === 'number' && Number.isInteger(value) && value >= (spec.min ?? -Infinity) && value <= (spec.max ?? Infinity)
    case 'locale': return typeof value === 'string' && value.length <= 35 && LOCALE_ID_PATTERN.test(value)
  }
}

export function sanitizeSettingsValue(ns: string, raw: unknown): Record<string, unknown> {
  const spec = LOCAL_SETTINGS_SPECS[ns]
  const out: Record<string, unknown> = {}
  if (!spec || !raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [field, fieldSpec] of Object.entries(spec.fields)) {
    const v = (raw as Record<string, unknown>)[field]
    if (v !== undefined && isValidSettingsFieldValue(fieldSpec, v)) out[field] = v
  }
  return out
}

export function settingsNsView(ns: string, userValue: Record<string, unknown> = {}, revision = 0): SettingsNamespaceView {
  const spec = LOCAL_SETTINGS_SPECS[ns]
  const user = sanitizeSettingsValue(ns, userValue)
  return {
    ns,
    schema: spec?.schema ?? {type: 'object', dict: {}},
    value: {...(spec?.base ?? {}), ...user},
    autoGenerate: true,
    applies: 'live',
    revision,
    secrets: [],
    base: {...(spec?.base ?? {})},
    user,
  }
}

export function describeSettingsFull(
  generalValue: UiSettingsGeneralValue = {},
  generalRevision = 0,
  localStates: Record<string, {value: Record<string, unknown>; revision: number}> = {},
  includeLocal = true,
): SettingsDescribeView {
  // Gateway/local scopes only: in native DeepSeek scope the adapter
  // forwards describe/mutate/update to the Host's own settings document
  // (see gateway-adapter.ts) instead of building local views, so this
  // builder's includeLocal=false path is retained only for callers that
  // explicitly want the welcome namespace alone.
  const namespaces: SettingsNamespaceView[] = [uiSettingsGeneralView(generalValue, generalRevision)]
  if (includeLocal) {
    for (const ns of Object.keys(LOCAL_SETTINGS_SPECS)) {
      const state = localStates[ns]
      namespaces.push(settingsNsView(ns, state?.value ?? {}, state?.revision ?? 0))
    }
  }
  return {writable: true, hasDocument: false, namespaces}
}
