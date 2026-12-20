/**
 * Durable settings document for the gateway adapter.
 *
 * One store backs every served namespace ('ui-settings-general' welcome
 * acknowledgement, 'ui-chat', 'ui-theme', 'locale', 'ui-settings'):
 * in the Electron shell it is the main-process settings-store IPC (one
 * JSON file in the per-install userData dir, shared with the plugin
 * enablement list and mirrored localStorage entries); in browser preview
 * builds it falls back to per-origin localStorage, which the preview
 * server's temporary ports cannot keep — the IPC store is the channel
 * that survives port changes and restarts.
 *
 * Mutations persist BEFORE success is answered (Electron) so a confirmed
 * save is never lost to a crash between reply and write. Legacy sources
 * migrate on first load: the ui-notice IPC file (welcome field) and the
 * 'cmc.dsh.uiChat' localStorage key (chat choices made before the store
 * existed).
 */
import { bridge, str } from './bridge.ts'
import {
  LOCAL_SETTINGS_SPECS,
  UI_SETTINGS_GENERAL_NS,
  sanitizeSettingsValue,
  isValidSettingsFieldValue,
  type UiChatValue,
} from '../settings-data.ts'

export interface SettingsDoc {
  namespaces: Record<string, { value: Record<string, unknown>; revision: number }>
  disabledPlugins: string[]
  localStorage: Record<string, string>
}

const emptyDoc = (): SettingsDoc => ({ namespaces: {}, disabledPlugins: [], localStorage: {} })

const storeState: { doc: SettingsDoc; loaded: boolean; loading: Promise<void> | null; ipcMode: boolean } = {
  doc: emptyDoc(),
  loaded: false,
  loading: null,
  ipcMode: false,
}

function bridgeOrNull(): any | null {
  try { return bridge() } catch { return null }
}

/** Legacy per-origin keys read/written only when no IPC store exists. */
const PREVIEW_KEYS: Record<string, string> = {
  'ui-settings-general': 'cmc.dsh.welcomeNoticeVersion',
  'ui-chat': 'cmc.dsh.uiChat',
}

function previewRead(ns: string): Record<string, unknown> {
  try {
    const raw = (globalThis as any).localStorage?.getItem?.(PREVIEW_KEYS[ns] ?? `cmc.dsh.settings.${ns}`)
    if (typeof raw !== 'string' || !raw) return {}
    if (ns === UI_SETTINGS_GENERAL_NS) return { welcomeNoticeVersion: raw }
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch { return {} }
}

function previewWrite(ns: string, userValue: Record<string, unknown>): void {
  try {
    const storage = (globalThis as any).localStorage
    if (!storage) return
    if (ns === UI_SETTINGS_GENERAL_NS) {
      const v = userValue.welcomeNoticeVersion
      if (typeof v === 'string') storage.setItem?.(PREVIEW_KEYS[ns], v)
      return
    }
    storage.setItem?.(PREVIEW_KEYS[ns] ?? `cmc.dsh.settings.${ns}`, JSON.stringify(userValue))
  } catch { /* storage unavailable: in-memory only */ }
}

function sanitizeDoc(raw: any): SettingsDoc {
  const doc = emptyDoc()
  if (!raw || typeof raw !== 'object') return doc
  const namespaces = raw.namespaces && typeof raw.namespaces === 'object' ? raw.namespaces : {}
  for (const [ns, entry] of Object.entries<any>(namespaces)) {
    if (ns === UI_SETTINGS_GENERAL_NS) {
      const v = (entry as any)?.value?.welcomeNoticeVersion
      doc.namespaces[ns] = {
        value: typeof v === 'string' && v && v.length <= 64 ? { welcomeNoticeVersion: v } : {},
        revision: Number.isSafeInteger((entry as any)?.revision) && (entry as any).revision > 0 ? (entry as any).revision : 0,
      }
    } else if (LOCAL_SETTINGS_SPECS[ns]) {
      doc.namespaces[ns] = {
        value: sanitizeSettingsValue(ns, (entry as any)?.value),
        revision: Number.isSafeInteger((entry as any)?.revision) && (entry as any).revision > 0 ? (entry as any).revision : 0,
      }
    }
  }
  if (Array.isArray(raw.disabledPlugins)) {
    doc.disabledPlugins = raw.disabledPlugins.filter((id: any) => typeof id === 'string' && id.length > 0 && id.length <= 214)
  }
  const local = raw.localStorage && typeof raw.localStorage === 'object' ? raw.localStorage : {}
  for (const [key, value] of Object.entries<any>(local)) {
    if (typeof key === 'string' && key.length > 0 && key.length <= 128 && typeof value === 'string' && value.length <= 65536) {
      doc.localStorage[key] = value
    }
  }
  return doc
}

export async function loadSettingsStore(): Promise<SettingsDoc> {
  if (storeState.loaded) return storeState.doc
  if (!storeState.loading) {
    storeState.loading = (async () => {
      const host = bridgeOrNull()
      storeState.ipcMode = typeof host?.settingsStoreGet === 'function' && typeof host?.settingsStoreSet === 'function'
      if (storeState.ipcMode) {
        try {
          storeState.doc = sanitizeDoc(await host.settingsStoreGet())
        } catch { /* fall through to legacy sources below */ }
      }
      // Legacy migration: welcome field from the ui-notice IPC file,
      // chat choices from the pre-store localStorage key. Adopted only
      // where the store has no value yet; the next successful mutate
      // persists them into the durable doc.
      if (!storeState.doc.namespaces[UI_SETTINGS_GENERAL_NS]?.value?.welcomeNoticeVersion) {
        try {
          const saved = await host?.uiNoticeGet?.()
          if (saved && typeof saved.welcomeNoticeVersion === 'string' && saved.welcomeNoticeVersion) {
            storeState.doc.namespaces[UI_SETTINGS_GENERAL_NS] = { value: { welcomeNoticeVersion: saved.welcomeNoticeVersion }, revision: 0 }
          }
        } catch { /* preview builds: preview keys below */ }
      }
      for (const ns of [UI_SETTINGS_GENERAL_NS, ...Object.keys(LOCAL_SETTINGS_SPECS)]) {
        if (storeState.doc.namespaces[ns]) continue
        const legacy = previewRead(ns)
        if (Object.keys(legacy).length) {
          storeState.doc.namespaces[ns] = {
            value: ns === UI_SETTINGS_GENERAL_NS ? legacy : sanitizeSettingsValue(ns, legacy),
            revision: 0,
          }
        }
      }
      storeState.loaded = true
    })()
  }
  await storeState.loading
  return storeState.doc
}

export function getSettingsNsState(ns: string): { value: Record<string, unknown>; revision: number } {
  const entry = storeState.doc.namespaces[ns]
  return { value: entry?.value ?? {}, revision: entry?.revision ?? 0 }
}

/** Persist the whole doc through IPC; resolves false when unavailable/failed. */
export async function persistSettingsDoc(doc: SettingsDoc = storeState.doc): Promise<boolean> {
  const host = bridgeOrNull()
  if (typeof host?.settingsStoreSet !== 'function') return false
  try { return !!(await host.settingsStoreSet(doc)) } catch { return false }
}

/**
 * Single serialized write queue for the whole doc. Every mutation and
 * every mirror persist runs inside this queue and reads the CURRENT doc
 * when its turn comes, so a queued successor can never land an older
 * whole-doc snapshot over a newer one (the previous per-mutate tail let
 * the mirror's unqueued persist and cross-namespace mutates overwrite
 * each other). Main additionally preserves disabledPlugins on
 * settings:set, so a renderer doc built before a plugin toggle cannot
 * revert it.
 */
let settingsWriteTail: Promise<unknown> = Promise.resolve()

export function enqueueSettingsWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = settingsWriteTail.then(task, task)
  settingsWriteTail = run.catch(() => undefined)
  return run
}

type LocalWriteResult = { ok: true; value: Record<string, unknown>; revision: number } | { ok: false; code: string; message: string }

async function commitLocalWrite(
  ns: string,
  expectedRevision: any,
  build: (current: Record<string, unknown>) => { ok: true; next: Record<string, unknown> } | { ok: false; code: string; message: string },
): Promise<LocalWriteResult> {
  await loadSettingsStore()
  return enqueueSettingsWrite(async () => {
    const current = getSettingsNsState(ns)
    if (expectedRevision !== undefined && expectedRevision !== null && Number(expectedRevision) !== current.revision) {
      return { ok: false, code: 'settings/conflict', message: 'settings revision conflict' }
    }
    const built = build({ ...current.value })
    if (built.ok === false) return built
    const isGeneral = ns === UI_SETTINGS_GENERAL_NS
    const sanitized = isGeneral ? built.next : sanitizeSettingsValue(ns, built.next)
    const revision = current.revision + 1
    if (storeState.ipcMode) {
      const nextDoc: SettingsDoc = {
        namespaces: { ...storeState.doc.namespaces, [ns]: { value: sanitized, revision } },
        disabledPlugins: storeState.doc.disabledPlugins,
        localStorage: storeState.doc.localStorage,
      }
      if (!(await persistSettingsDoc(nextDoc))) {
        return { ok: false, code: 'settings/persistence-unavailable', message: 'ui settings persistence unavailable' }
      }
      storeState.doc = nextDoc
    } else {
      storeState.doc.namespaces[ns] = { value: sanitized, revision }
      previewWrite(ns, sanitized)
    }
    if (isGeneral) {
      uiGeneralState.value = { welcomeNoticeVersion: sanitized.welcomeNoticeVersion as string | undefined }
      uiGeneralState.revision = revision
    }
    return { ok: true, value: sanitized, revision }
  })
}

/**
 * Validate and apply one namespace mutation, persisting first (IPC mode)
 * so success always means durable. Preview mode persists to localStorage
 * and always commits in-memory. Returns the updated user value/revision
 * or a failure envelope the adapter maps to rpc `fail`.
 */
export async function mutateSettingsNs(
  ns: string,
  ops: any[],
  expectedRevision: any,
): Promise<LocalWriteResult> {
  const isGeneral = ns === UI_SETTINGS_GENERAL_NS
  const spec = LOCAL_SETTINGS_SPECS[ns]
  if (!isGeneral && !spec) return { ok: false, code: 'settings/read-only', message: 'settings namespace is not writable in this deployment' }
  if (!Array.isArray(ops) || !ops.length) return { ok: false, code: 'settings/read-only', message: 'settings namespace is not writable in this deployment' }
  return commitLocalWrite(ns, expectedRevision, (current) => {
    const next: Record<string, unknown> = { ...current }
    for (const op of ops) {
      const field = Array.isArray(op?.path) && op.path.length === 1 ? op.path[0] : undefined
      if (!op || typeof op.op !== 'string' || !field) {
        return { ok: false, code: 'settings/read-only', message: 'only single-field settings writes are writable' }
      }
      if (isGeneral) {
        if (op.op !== 'set' || field !== 'welcomeNoticeVersion' || typeof op.value !== 'string' || !op.value || op.value.length > 64) {
          return { ok: false, code: 'settings/read-only', message: 'only the welcome-notice acknowledgement is writable' }
        }
        next.welcomeNoticeVersion = op.value
        continue
      }
      const fieldSpec = spec!.fields[field]
      if (!fieldSpec) return { ok: false, code: 'settings/read-only', message: 'settings value is not writable in this deployment' }
      if (op.op === 'set') {
        if (!isValidSettingsFieldValue(fieldSpec, op.value)) {
          return { ok: false, code: 'settings/read-only', message: 'settings value is not writable in this deployment' }
        }
        next[field] = op.value
      } else if (op.op === 'unset') {
        delete next[field]
      } else {
        return { ok: false, code: 'settings/read-only', message: 'only single-field settings writes are writable' }
      }
    }
    return { ok: true, next }
  })
}

/**
 * Local equivalent of the Host's settings/update: merge a patch into the
 * stored user section under the same field validation and revision
 * fence as mutate. A null patch value unsets the field (the local specs
 * are scalar-only, so there is no deeper merge). Used by surfaces that
 * write through update in gateway/local scopes.
 */
export async function updateLocalSettingsNs(
  ns: string,
  patch: any,
  expectedRevision: any,
): Promise<LocalWriteResult> {
  const isGeneral = ns === UI_SETTINGS_GENERAL_NS
  const spec = LOCAL_SETTINGS_SPECS[ns]
  if (!isGeneral && !spec) return { ok: false, code: 'settings/read-only', message: 'settings namespace is not writable in this deployment' }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) {
    return { ok: false, code: 'settings/rejected', message: 'settings patch must be a non-empty object' }
  }
  return commitLocalWrite(ns, expectedRevision, (current) => {
    const next: Record<string, unknown> = { ...current }
    for (const [field, value] of Object.entries(patch)) {
      if (isGeneral) {
        if (field !== 'welcomeNoticeVersion' || typeof value !== 'string' || !value || value.length > 64) {
          return { ok: false, code: 'settings/read-only', message: 'only the welcome-notice acknowledgement is writable' }
        }
        next.welcomeNoticeVersion = value
        continue
      }
      const fieldSpec = spec!.fields[field]
      if (!fieldSpec) return { ok: false, code: 'settings/rejected', message: 'settings value is not writable in this deployment' }
      if (value === null) delete next[field]
      else if (!isValidSettingsFieldValue(fieldSpec, value)) return { ok: false, code: 'settings/rejected', message: 'settings value is not writable in this deployment' }
      else next[field] = value
    }
    return { ok: true, next }
  })
}

/**
 * localStorage keys whose values must survive the preview server's
 * temporary ports. The sidebar shortcut-nav patch reads/writes
 * 'cmc.dsh.sidebar-nav-visible' synchronously, its native-panel
 * visibility keys ('cmc.dsh.sidebar-panels-unpinned' — the hidden panel
 * id list restored into the memory-only upstream pin store — plus
 * 'cmc.dsh.sidebar-fixed-panel-visible' for the fixed plugins panel and
 * 'cmc.dsh.sidebar-native-more-visible' for the native More row and
 * 'cmc.dsh.sidebar-section-order' for the workspace section order
 * (projects/active/pinned/recent) the same way, the Bot panel (@cmc/assistant) reads/writes
 * 'cmc.dsh.bot-display-names' likewise, and the workspace drag order
 * ('cmc.dsh.workspace-order', written by workspace/insertBefore in the
 * gateway adapter) mirrors so a restart on a new preview port restores
 * the user's project order instead of falling back to recency/name, so the mirror seeds
 * localStorage from the durable doc at
 * transport start and persists every later write through the same
 * serialized IPC queue as settings mutations (readers must not write
 * the settings doc themselves). After seeding, a 'cmc:settings-seeded'
 * window event lets cold-start readers that mounted before the seed
 * landed re-read their key. In preview builds (no IPC) the mirror is
 * a no-op and localStorage stays per-origin.
 */
export const MIRRORED_STORAGE_KEYS = [
  'cmc.dsh.sidebar-nav-visible',
  'cmc.dsh.sidebar-panels-unpinned',
  'cmc.dsh.sidebar-fixed-panel-visible',
  'cmc.dsh.sidebar-native-more-visible',
  'cmc.dsh.sidebar-section-order',
  'cmc.dsh.bot-display-names',
  'cmc.dsh.workspace-order',
  'cmc.dsh.workspace-titles',
] as const

let mirrorInstalled = false
let mirrorSeeding = false
// Resolves once the durable values have been seeded into localStorage
// (null when no IPC store exists and nothing will ever seed). Cold-start
// readers that parsed their key before the seed landed (the gateway
// adapter's workspace order) await this on first use so the first frame
// already reflects the durable order instead of correcting afterwards.
let mirrorSeedPromise: Promise<void> | null = null

export function settingsMirrorSeeded(): Promise<void> {
  return mirrorSeedPromise ?? Promise.resolve()
}

export function installDurableLocalStorageMirror(): void {
  if (mirrorInstalled) return
  mirrorInstalled = true
  const host = bridgeOrNull()
  if (typeof host?.settingsStoreGet !== 'function') return
  const storage: any = (globalThis as any).localStorage
  if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') return
  const queuePersist = () => {
    // Through the same serialized queue as mutations, reading the doc
    // when the turn comes: a mirror persist can therefore never land
    // a stale whole-doc snapshot over a mutation that committed after
    // the mirror write was queued.
    void enqueueSettingsWrite(async () => {
      await loadSettingsStore()
      if (storeState.ipcMode) await persistSettingsDoc(storeState.doc)
    }).catch(() => undefined)
  }
  // Plain functions, never .bind(target): when the wrapper lands on
  // Storage.prototype, binding the native method to the prototype makes
  // every call throw "Illegal invocation" (the receiver is not a Storage
  // instance), which breaks ALL localStorage writes — mirrored keys and
  // plain ones such as the harness catalog alike. Forward the caller's
  // receiver to the original method untouched, and mirror only when that
  // receiver is this localStorage instance, so sessionStorage (same
  // prototype) writes stay local. Instance fallbacks (test doubles whose
  // methods close over their backing map) keep working because such
  // methods ignore `this` and normal calls still carry it.
  const wrapSet = (target: any) => {
    const original = target.setItem
    if (typeof original !== 'function') return false
    try {
      target.setItem = function (this: any, key: string, value: any) {
        const result = original.call(this, key, value)
        if (!mirrorSeeding && this === storage && (MIRRORED_STORAGE_KEYS as readonly string[]).includes(key)) {
          storeState.doc.localStorage[key] = String(value)
          queuePersist()
        }
        return result
      }
      return (target.setItem as any) !== original
    } catch { return false }
  }
  const wrapRemove = (target: any) => {
    const original = target.removeItem
    if (typeof original !== 'function') return false
    try {
      target.removeItem = function (this: any, key: string) {
        const result = original.call(this, key)
        if (!mirrorSeeding && this === storage && (MIRRORED_STORAGE_KEYS as readonly string[]).includes(key)) {
          delete storeState.doc.localStorage[key]
          queuePersist()
        }
        return result
      }
      return (target.removeItem as any) !== original
    } catch { return false }
  }
  const proto = (globalThis as any).Storage?.prototype
  const wrappedProto = proto ? wrapSet(proto) : false
  if (!wrappedProto) {
    wrapSet(storage)
    wrapRemove(storage)
  } else {
    wrapRemove(proto)
  }
  mirrorSeedPromise = (async () => {
    const doc = await loadSettingsStore()
    mirrorSeeding = true
    try {
      for (const key of MIRRORED_STORAGE_KEYS) {
        const durable = doc.localStorage[key]
        if (typeof durable === 'string') {
          try { storage.setItem(key, durable) } catch { /* storage unavailable */ }
        }
      }
    } finally { mirrorSeeding = false }
    try { (globalThis as any).dispatchEvent?.(new (globalThis as any).Event('cmc:settings-seeded')) } catch { /* 无事件环境忽略 */ }
  })().catch(() => undefined)
}

/**
 * Client-plugin inventory + enablement over the preview server's scan.
 * Entry ids are the scan's registration ids (preview-server.mjs
 * `registrationIdOf` results — the same ids the boot graph and
 * `/plugins/<id>/client.js` routes key on), so the settings inventory
 * and the loader can never disagree about identity. Enablement is the
 * durable disabled set in the settings doc: toggling persists first,
 * then asks main to re-scan; when the live graph cannot change without
 * a restart the answer says so ('restart-required') instead of faking
 * an applied toggle. The boot module that carries the loader itself is
 * read-only — disabling it would brick the next start.
 */
const BOOTSTRAP_PLUGIN_ID = '@deepseek-ai/dsh-client-modules'

export interface PluginInventoryRaw {
  packages: string[]
  disabledPlugins: string[]
}

export async function fetchPluginInventory(): Promise<PluginInventoryRaw | null> {
  const host = bridgeOrNull()
  if (typeof host?.pluginInventory !== 'function') return null
  let raw: any
  try { raw = await host.pluginInventory() } catch { return null }
  if (!raw || !Array.isArray(raw.packages)) return null
  const packages = raw.packages.filter((id: any) => typeof id === 'string' && id.length > 0 && id.length <= 214)
  const disabled = new Set<string>(Array.isArray(raw.disabledPlugins) ? raw.disabledPlugins : [])
  await loadSettingsStore().catch(() => undefined)
  for (const id of storeState.doc.disabledPlugins) disabled.add(id)
  return { packages, disabledPlugins: [...disabled] }
}

function pluginEntries(raw: PluginInventoryRaw) {
  const disabled = new Set(raw.disabledPlugins)
  return raw.packages.map((id) => ({
    entryId: id,
    moduleName: id,
    enabled: !disabled.has(id),
    fiberPhase: disabled.has(id) ? null : 'active',
  }))
}

export async function pluginInventorySnapshot(): Promise<{ managementAvailable: boolean; entries: ReturnType<typeof pluginEntries> } | null> {
  const raw = await fetchPluginInventory()
  if (!raw) return null
  return { managementAvailable: true, entries: pluginEntries(raw) }
}

export async function pluginManagerListPlugins(): Promise<any[] | null> {
  const raw = await fetchPluginInventory()
  if (!raw) return null
  return pluginEntries(raw).map((entry) => entry.entryId === BOOTSTRAP_PLUGIN_ID
    ? { ...entry, readOnlyReason: 'unaddressable' }
    : { ...entry, patchId: entry.entryId })
}

export async function pluginManagerListBundles(): Promise<any[] | null> {
  const raw = await fetchPluginInventory()
  if (!raw) return null
  const disabled = new Set(raw.disabledPlugins)
  return raw.packages.map((id) => ({
    name: id,
    official: id.startsWith('@deepseek-ai/'),
    availability: 'installation',
    listedByDefault: true,
    enabled: !disabled.has(id),
    installed: true,
    optional: false,
    removable: false,
    updatable: false,
    ...(id === BOOTSTRAP_PLUGIN_ID ? { readOnlyReason: 'unaddressable' } : {}),
    rows: [{ rowId: id, moduleName: id, entryId: id, overrides: [] }],
  }))
}

export function normalizePluginToggleArgs(args: any): { id: string; enabled: any } {
  const raw: any = Array.isArray(args) ? args : (args?.request ?? args ?? {})
  if (Array.isArray(raw)) return { id: str(raw[0]), enabled: raw[1] }
  return { id: str(raw?.id ?? raw?.name ?? raw?.entryId), enabled: raw?.enabled }
}

export async function setPluginEnabled(target: string, enabled: any): Promise<any | null> {
  const host = bridgeOrNull()
  if (typeof host?.pluginSetEnabled !== 'function') return null
  if (typeof enabled !== 'boolean') {
    return { changed: false, application: 'failed', stage: 'enable', target, error: { code: 'invalid-spec', diagnostic: 'enabled must be a boolean' } }
  }
  const raw = await fetchPluginInventory()
  if (!raw) return null
  if (target === BOOTSTRAP_PLUGIN_ID) {
    return { changed: false, application: 'failed', stage: 'enable', target, enabled, error: { code: 'unaddressable', diagnostic: 'the client module loader cannot be disabled' } }
  }
  if (!raw.packages.includes(target) && !raw.disabledPlugins.includes(target)) {
    return { changed: false, application: 'failed', stage: 'enable', target, enabled, error: { code: 'unknown-plugin', diagnostic: 'unknown plugin id' } }
  }
  const wasEnabled = !raw.disabledPlugins.includes(target)
  let answer: any
  try { answer = await host.pluginSetEnabled(target, enabled) } catch { return null }
  if (!answer?.ok) return null
  const applied = answer.applied === true
  return {
    changed: wasEnabled !== enabled,
    application: applied ? 'applied' : 'restart-required',
    ...applied ? {} : { restartReason: 'no-hmr' },
    stage: 'enable',
    target,
    enabled,
  }
}

/**
 * Legacy facades kept for existing importers. The store above is the
 * single truth; these objects are refreshed from it on load/mutate.
 */
export const uiGeneralState: {
  value: { welcomeNoticeVersion?: string }
  revision: number
  loaded: boolean
} = { value: {}, revision: 0, loaded: false }

export const uiChatState: {
  value: UiChatValue
  revision: number
  loaded: boolean
} = { value: {}, revision: 0, loaded: false }

export async function loadUiGeneral(): Promise<void> {
  await loadSettingsStore()
  const state = getSettingsNsState(UI_SETTINGS_GENERAL_NS)
  uiGeneralState.value = { welcomeNoticeVersion: state.value.welcomeNoticeVersion as string | undefined }
  uiGeneralState.revision = state.revision
  uiGeneralState.loaded = true
}

export function loadUiChat(): void {
  const state = getSettingsNsState('ui-chat')
  uiChatState.value = sanitizeSettingsValue('ui-chat', state.value) as UiChatValue
  uiChatState.revision = state.revision
  uiChatState.loaded = true
}

export function persistUiChat(): boolean {
  previewWrite('ui-chat', uiChatState.value)
  return true
}

export function normalizeMutateArgs(args: any): { ns: string; ops: any[]; expectedRevision: any } {
  const raw: any = Array.isArray(args) ? args : (args?.request ?? args ?? {})
  if (Array.isArray(raw)) return { ns: str(raw[0]), ops: Array.isArray(raw[1]) ? raw[1] : [], expectedRevision: raw[2] }
  return { ns: str(raw?.namespace ?? raw?.ns), ops: Array.isArray(raw?.ops) ? raw.ops : [], expectedRevision: raw?.expectedRevision ?? raw?.revision }
}

// Seed the durable mirror as soon as the transport evaluates: the
// sidebar bundle reads its localStorage key on first render, which
// happens after this script but potentially before any settings RPC.
installDurableLocalStorageMirror()
