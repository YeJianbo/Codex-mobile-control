import type { GatewayTransport } from '../gateway-adapter.ts'
import { describeSettingsFull, uiSettingsGeneralView, settingsNsView, LOCAL_SETTINGS_SPECS, UI_SETTINGS_GENERAL_NS } from '../settings-data.ts'
import { ok, fail, str } from './bridge.ts'
import type { RpcResult } from './bridge.ts'
import { loadSettingsStore, getSettingsNsState, mutateSettingsNs, updateLocalSettingsNs, normalizeMutateArgs, pluginInventorySnapshot, pluginManagerListPlugins, pluginManagerListBundles, setPluginEnabled, normalizePluginToggleArgs } from './settings.ts'

export async function settingsRpc(host: GatewayTransport, endpoint: string, args: any, signal?: AbortSignal): Promise<RpcResult> {
  switch (endpoint) {
    case 'settings/describe': {
      const nativeScope = host.currentHarness === 'deepseek' && host.native.nativeBridgeAvailable()
      if (nativeScope) {
        // Native scope reads the Host's own settings document through
        // the bridge (redacted views, real revisions and schemas)
        // instead of the local store: agent-loop, shell, subagent,
        // model and web namespaces exist only there. Joining an
        // in-flight harness entry is fine; initiating one (and
        // potentially spawning DeepSeek) from the settings panel is
        // not, so an unentered scope answers not-active.
        const ready = await host.native.nativeReadyWithoutEnter()
        if (!ready.ok) return fail(ready.message as string, ready.code as string)
        const described = await host.native.nativeCallOrFail('settingsDescribe', {})
        if (described.ok === false) return fail(described.message, described.code)
        const value = described.value
        if (!value || !Array.isArray(value.namespaces)) return fail('原生 DSH 设置服务返回异常', 'settings/unavailable')
        return ok({ writable: value.writable !== false, hasDocument: value.hasDocument !== false, namespaces: value.namespaces })
      }
      await loadSettingsStore()
      const general = getSettingsNsState(UI_SETTINGS_GENERAL_NS)
      const localStates: Record<string, {value: Record<string, unknown>; revision: number}> = {}
      for (const ns of Object.keys(LOCAL_SETTINGS_SPECS)) localStates[ns] = getSettingsNsState(ns)
      return ok(describeSettingsFull(
        {welcomeNoticeVersion: general.value.welcomeNoticeVersion as string | undefined},
        general.revision,
        localStates,
        true,
      ))
    }
    case 'settings/mutate': {
      const {ns, ops, expectedRevision} = normalizeMutateArgs(args)
      if (host.currentHarness === 'deepseek' && host.native.nativeBridgeAvailable()) {
        const ready = await host.native.nativeReadyWithoutEnter()
        if (!ready.ok) return fail(ready.message as string, ready.code as string)
        const mutated = await host.native.nativeCallOrFail('settingsMutate', {ns, ops, expectedRevision})
        if (mutated.ok === false) return fail(mutated.message, mutated.code)
        return ok(mutated.value)
      }
      const mutated = await mutateSettingsNs(ns, ops, expectedRevision)
      if (mutated.ok === false) return fail(mutated.message, mutated.code)
      return ok(ns === UI_SETTINGS_GENERAL_NS
        ? uiSettingsGeneralView({welcomeNoticeVersion: mutated.value.welcomeNoticeVersion as string | undefined}, mutated.revision)
        : settingsNsView(ns, mutated.value, mutated.revision))
    }
    case 'settings/update': {
      const raw: any = (args as any)?.request ?? args ?? {}
      const ns = str(Array.isArray(raw) ? raw[0] : (raw?.ns ?? raw?.namespace))
      const patch = Array.isArray(raw) ? raw[1] : raw?.patch
      const expectedRevision = Array.isArray(raw) ? raw[2] : (raw?.expectedRevision ?? raw?.revision)
      if (host.currentHarness === 'deepseek' && host.native.nativeBridgeAvailable()) {
        const ready = await host.native.nativeReadyWithoutEnter()
        if (!ready.ok) return fail(ready.message as string, ready.code as string)
        const updated = await host.native.nativeCallOrFail('settingsUpdate', {ns, patch, expectedRevision})
        if (updated.ok === false) return fail(updated.message, updated.code)
        return ok(updated.value)
      }
      const updated = await updateLocalSettingsNs(ns, patch, expectedRevision)
      if (updated.ok === false) return fail(updated.message, updated.code)
      return ok(ns === UI_SETTINGS_GENERAL_NS
        ? uiSettingsGeneralView({welcomeNoticeVersion: updated.value.welcomeNoticeVersion as string | undefined}, updated.revision)
        : settingsNsView(ns, updated.value, updated.revision))
    }
    case 'settings/openSettingsDocument': {
      // Opens the Host's own profile-patch document through its
      // settings controller; no path travels from this renderer.
      // Gateway/local scopes own no such document (the local JSON
      // store is not a user-editable settings file), and their
      // describe already answers hasDocument:false so the header
      // action stays hidden there.
      if (host.currentHarness === 'deepseek' && host.native.nativeBridgeAvailable()) {
        const ready = await host.native.nativeReadyWithoutEnter()
        if (!ready.ok) return fail(ready.message as string, ready.code as string)
        const opened = await host.native.nativeCallOrFail('settingsOpenDocument', {})
        if (opened.ok === false) return fail(opened.message, opened.code)
        return ok(opened.value)
      }
      return fail('本地设置没有可打开的设置文档', 'settings/document-unavailable')
    }
    case 'pluginInventory/list': {
      const snapshot = await pluginInventorySnapshot()
      return snapshot ? ok(snapshot) : fail('插件清单不可用', 'plugin-manager/unavailable')
    }
    case 'pluginManager/listPlugins': {
      const rows = await pluginManagerListPlugins()
      return rows ? ok(rows) : fail('插件清单不可用', 'plugin-manager/unavailable')
    }
    case 'pluginManager/listBundles': {
      const rows = await pluginManagerListBundles()
      return rows ? ok(rows) : fail('插件清单不可用', 'plugin-manager/unavailable')
    }
    case 'pluginManager/setPluginEnabled':
    case 'pluginManager/setBundleEnabled': {
      const {id, enabled} = normalizePluginToggleArgs(args)
      const result = await setPluginEnabled(id, enabled)
      return result ? ok(result) : fail('插件启停不可用', 'plugin-manager/unavailable')
    }
    default: return fail(`gateway adapter: unsupported endpoint ${endpoint}`)
  }
}
