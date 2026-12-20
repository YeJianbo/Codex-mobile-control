/**
 * CMC sidebar shortcut nav: the `sidebar.footer.action` registrants rendered
 * as a single column above the workspaces (main rows for the always-visible
 * entries, the rest kept mounted inside the native-popover「更多工具」浮层),
 * plus the「自定义侧边栏」checklist that also toggles the native panels and
 * the native「更多」launcher.
 *
 * This module is built by patches/manage-group.mjs (esbuild, CJS bundle
 * wrapped in an IIFE) and injected inside the locked sidebar bundle's
 * factory, so it runs as part of that module — it is not loaded as a
 * separate plugin and owns no ModuleLoader registration. react and
 * react/jsx-runtime stay external and resolve through the factory's
 * require; the primitives icons/Tooltip arrive as props from the sidebar
 * shell, which already holds them.
 *
 * Visibility state (all persisted on this machine, same keys as before):
 * - always-visible shortcut ids: `cmc.dsh.sidebar-nav-visible` (JSON array,
 *   defaults to the first three entries);
 * - native「更多」launcher: `cmc.dsh.sidebar-native-more-visible` ("1"/"0",
 *   default shown) — gates the launcher row only, never its registration;
 * - fixed「插件」panel: `cmc.dsh.sidebar-fixed-panel-visible` ("1"/"0",
 *   default shown) — upstream pinning refuses to unpin that panel, so its
 *   row is gated here instead of through unpinned/setPinned;
 * - ordinary hidden panels: `cmc.dsh.sidebar-panels-unpinned` (JSON id list)
 *   — the upstream pin store is memory-only, so the list is restored into
 *   setPinned in a layout effect, re-read when the settings mirror seeds
 *   late, and written back on every later unpinned change.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'

export interface SidebarNavEntry {
  readonly id: string
  readonly label: string
}

/** Shortcut entries in nav order; each renders once through the slot's `only` filter. */
export const CMC_NAV_ENTRIES: readonly SidebarNavEntry[] = [
  { id: 'cmc-assistant', label: 'Bot' },
  { id: 'cmc-huddle', label: '协作台' },
  { id: 'cmc-workflow-studio', label: '自动化' },
  { id: 'cmc-overview', label: '管理总览' },
  { id: 'cmc-statistics', label: '用量统计' },
  { id: 'cmc-model-accounts', label: '模型账户' },
  { id: 'cmc-activity', label: '活动' },
]

const CMC_NAV_DEFAULT_VISIBLE: readonly string[] = ['cmc-assistant', 'cmc-huddle', 'cmc-workflow-studio']
const CMC_NAV_VISIBLE_KEY = 'cmc.dsh.sidebar-nav-visible'
const CMC_NATIVE_MORE_VISIBLE_KEY = 'cmc.dsh.sidebar-native-more-visible'
const CMC_FIXED_PANEL_VISIBLE_KEY = 'cmc.dsh.sidebar-fixed-panel-visible'
const CMC_PANELS_UNPINNED_KEY = 'cmc.dsh.sidebar-panels-unpinned'
const FIXED_PANEL_ID = 'plugins'

/**
 * Nav styles, kept byte-identical to the `<style>` in patches/SidebarRoot.tsx
 * (the fork source carries the same nav inline): panel-row geometry, icon
 * rail, popover anchoring below the「更多工具」row (flip-inline only, never
 * above the anchor), brand coordination, and the customize submenu popover.
 */
export const NAV_CSS = `div:has(>[data-cmc-nav]){grid-template-rows:8px max-content max-content max-content}[data-cmc-nav]{grid-area:3/2;display:flex;flex-direction:column;gap:2px;flex:none;margin-bottom:8px}[data-cmc-nav-row]{position:relative;display:flex;align-items:center;box-sizing:border-box;min-height:36px;border-inline:var(--dsh-sidebar-paint-inset,3px) solid transparent;border-radius:var(--dsw-radius-md);color:var(--dsw-alias-label-primary)}@media(hover:hover){[data-cmc-nav-row]:hover{background-color:var(--dsw-alias-interactive-bg-hover)}}[data-cmc-nav-row]:has(>[data-slot] [data-cmc-nav-missing]){display:none}[data-cmc-nav-icon]{position:absolute;left:calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px));top:50%;transform:translateY(-50%);width:16px;height:16px;display:inline-flex;align-items:center;justify-content:center;pointer-events:none}[data-cmc-nav-row]>[data-slot]>*{flex:1;min-width:0}[data-cmc-nav-row]>[data-slot] button{display:flex!important;align-items:center!important;gap:4px!important;width:100%!important;box-sizing:border-box!important;min-height:36px!important;padding:7px calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px)) 7px calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px) + 16px + var(--dsh-sidebar-label-gap,6px))!important;border:none!important;background:transparent!important;color:inherit!important;font:inherit!important;line-height:22px!important;text-align:left!important;white-space:nowrap!important;cursor:pointer!important}[data-cmc-nav-row]>[data-slot] button:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}[data-cmc-nav-row]>[data-slot] button[aria-expanded="true"]{background-color:var(--dsw-alias-interactive-bg-hover)!important}[data-cmc-nav-row]>[data-slot] button>span:first-child[style*="border-radius: 50%"]{display:none}[data-cmc-nav-more],[data-cmc-nav-customize-toggle],[data-cmc-nav-panel-row]{display:flex;align-items:center;gap:var(--dsh-sidebar-label-gap,6px);width:100%;box-sizing:border-box;min-height:36px;padding:7px calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px));border:none;border-inline:var(--dsh-sidebar-paint-inset,3px) solid transparent;border-radius:var(--dsw-radius-md);background:transparent;color:inherit;font:inherit;line-height:22px;text-align:left;white-space:nowrap;cursor:pointer}[data-cmc-nav-more]>span,[data-cmc-nav-customize-toggle]>span,[data-cmc-nav-panel-row]>span{display:inline-flex;align-items:center;justify-content:center;flex:none}@media(hover:hover){[data-cmc-nav-more]:hover,[data-cmc-nav-customize-toggle]:hover,[data-cmc-nav-panel-row]:hover{background-color:var(--dsw-alias-interactive-bg-hover)}}[data-cmc-nav-more]:focus-visible,[data-cmc-nav-customize-toggle]:focus-visible,[data-cmc-nav-panel-row]:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}[data-cmc-nav-more][aria-expanded="true"]{background-color:var(--dsw-alias-interactive-bg-hover)!important}[data-cmc-nav-more-popover]{padding:6px;margin:0;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.35));border-radius:12px;background:var(--dsw-alias-fill-l1,Canvas);color:var(--dsw-alias-label-primary);box-shadow:0 12px 40px rgba(0,0,0,.35);min-width:200px;max-width:min(288px,calc(100vw - 24px));max-height:max(160px,calc(100dvh - anchor(bottom) - 8px));overflow-y:auto}@supports(position-area:block-end){[data-cmc-nav-more-popover]{position-area:block-end span-inline-end;position-try-fallbacks:flip-inline;inset:auto}}@supports not (position-area:block-end){[data-cmc-nav-more-popover]{position:fixed;inset:auto auto 16px 16px}}@media(prefers-reduced-motion:no-preference){[data-cmc-nav-more-popover]{opacity:0;translate:0 -4px;transition:opacity .1s ease-in-out,translate .1s ease-in-out;transition-behavior:allow-discrete}[data-cmc-nav-more-popover]:popover-open{opacity:1;translate:0 0}@starting-style{[data-cmc-nav-more-popover]:popover-open{opacity:0;translate:0 -4px}}}[data-cmc-nav-separator]{height:1px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.35));margin:6px 4px}[data-cmc-nav-customize]{display:flex;flex-direction:column;gap:2px;padding:2px 4px 4px}[data-cmc-nav-customize-row]{display:flex;align-items:center;gap:8px;min-height:32px;padding:4px 8px;border-radius:var(--dsw-radius-md);cursor:pointer;line-height:22px}@media(hover:hover){[data-cmc-nav-customize-row]:hover{background-color:var(--dsw-alias-interactive-bg-hover)}}[data-cmc-nav-customize-row] input{width:16px;height:16px;flex:none;margin:0;accent-color:var(--dsw-alias-state-business-primary,#9f2636);cursor:pointer}[data-cmc-nav-rail]{align-items:center}[data-cmc-nav-rail]>[data-cmc-nav-row]{width:36px;height:36px;min-height:36px;justify-content:center;border-inline:0}[data-cmc-nav-rail]>[data-cmc-nav-row] [data-cmc-nav-icon]{left:50%;transform:translate(-50%,-50%)}[data-cmc-nav-rail]>[data-cmc-nav-row]>[data-slot] button{padding:0!important;justify-content:center!important;font-size:0!important;line-height:0!important;overflow:hidden!important}[data-cmc-nav-rail]>[data-cmc-nav-more]{width:36px;height:36px;min-height:36px;padding:0;justify-content:center;border-inline:0}[data-window-drag]>:is(button,span)>span{gap:6px!important}[data-window-drag]>:is(button,span)>span>span:first-child :is(svg,img){width:20px!important;height:20px!important}[data-window-drag]>:is(button,span)>span>span:last-child{font-size:15px!important;font-weight:500!important;letter-spacing:0!important;line-height:20px!important;height:20px!important}[data-window-drag]>:is(button,span)>span>span:last-child>span{font-size:15px!important;font-weight:500!important}[data-sidebar-toggle]>span:first-child :is(svg,img){width:20px!important;height:20px!important}[data-cmc-nav-customize-toggle][aria-expanded="true"]{background-color:var(--dsw-alias-interactive-bg-hover)!important}[data-cmc-nav-customize-popover]:not(:popover-open){display:none}[data-cmc-nav-customize-popover]{padding:6px;margin:0;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.35));border-radius:12px;background:var(--dsw-alias-fill-l1,Canvas);color:var(--dsw-alias-label-primary);box-shadow:0 12px 40px rgba(0,0,0,.35);min-width:200px;max-width:min(260px,calc(100vw - 16px));max-height:calc(100dvh - 32px);overflow-y:auto}@supports(position-area:right){[data-cmc-nav-customize-popover]{position-area:right;align-self:anchor-center;margin-inline:12px;position-try-fallbacks:flip-inline;inset:auto}}@supports not (position-area:right){[data-cmc-nav-customize-popover]{position:fixed;inset:auto 16px 16px auto}}`;

/** Always-visible shortcut ids from this machine; unknown ids drop out. */
function readNavVisible(): string[] {
  try {
    const raw = localStorage.getItem(CMC_NAV_VISIBLE_KEY)
    if (raw === null) return [...CMC_NAV_DEFAULT_VISIBLE]
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed)
      ? CMC_NAV_ENTRIES.map(entry => entry.id).filter(id => parsed.includes(id) || (id === 'cmc-statistics' && parsed.includes('cmc-usage')))
      : [...CMC_NAV_DEFAULT_VISIBLE]
  } catch { return [...CMC_NAV_DEFAULT_VISIBLE] }
}

/** Boolean visibility stored as "1"/"0"; shown unless explicitly hidden. */
function readVisibleFlag(key: string): boolean {
  try { return localStorage.getItem(key) !== '0' } catch { return true }
}

function writeVisibleFlag(key: string, visible: boolean): void {
  try { localStorage.setItem(key, visible ? '1' : '0') } catch { /* private mode: choice still applies for the session */ }
}

/** Popover-capable element; the host's DOM lib types these methods loosely. */
type PopoverElement = HTMLDivElement & {
  showPopover: (options?: { source?: Element }) => void
  hidePopover: () => void
}

export interface UseCmcSidebarNavArgs {
  readonly unpinned: readonly string[]
  readonly setPinned: (id: string, pinned: boolean) => void
}

/**
 * All shortcut-nav state for one sidebar shell: entry visibility, the native
 * More / fixed-panel gates (read by the shell's own panel list), both
 * popovers, and the ordinary-panel unpinned persistence. The shell feeds
 * `unpinned`/`setPinned` from its pin store; pinning the fixed panel stays
 * with the shell wrapper, which routes that id to `setFixedPanelVisible`.
 */
export function useCmcSidebarNav({ unpinned, setPinned }: UseCmcSidebarNavArgs) {
  const [visibleIds, setVisibleIds] = useState<string[]>(readNavVisible)
  const [nativeMoreVisible, setNativeMoreVisible] = useState(() => readVisibleFlag(CMC_NATIVE_MORE_VISIBLE_KEY))
  const [fixedPanelVisible, setFixedPanelVisible] = useState(() => readVisibleFlag(CMC_FIXED_PANEL_VISIBLE_KEY))
  const [moreOpen, setMoreOpen] = useState(false)
  const [customizeOpen, setCustomizeOpen] = useState(false)
  const moreRef = useRef<HTMLDivElement>(null)
  const customizeRef = useRef<HTMLDivElement>(null)
  const customizeToggleRef = useRef<HTMLButtonElement>(null)
  const uid = useId().replaceAll(':', '')
  const moreAnchorName = `--cmc-nav-more-${uid}`
  const moreId = `cmc-nav-more-${uid}`
  const customizeAnchorName = `--cmc-nav-customize-${uid}`
  const customizeId = `cmc-nav-customize-${uid}`

  const setEntryVisible = (id: string, visible: boolean): void => {
    const next = CMC_NAV_ENTRIES.map(entry => entry.id)
      .filter(entryId => entryId === id ? visible : visibleIds.includes(entryId))
    setVisibleIds(next)
    try { localStorage.setItem(CMC_NAV_VISIBLE_KEY, JSON.stringify(next)) } catch { /* private mode: choice still applies for the session */ }
  }
  const setNativeMoreVisibleFlag = (visible: boolean): void => {
    setNativeMoreVisible(visible)
    writeVisibleFlag(CMC_NATIVE_MORE_VISIBLE_KEY, visible)
  }
  const setFixedPanelVisibleFlag = (visible: boolean): void => {
    setFixedPanelVisible(visible)
    writeVisibleFlag(CMC_FIXED_PANEL_VISIBLE_KEY, visible)
  }

  const closeCustomize = (focusToggle: boolean): void => {
    try { (customizeRef.current as PopoverElement | null)?.hidePopover() } catch { /* already closed */ }
    if (focusToggle) customizeToggleRef.current?.focus({ preventScroll: true })
  }
  const toggleCustomize = (event: { detail: number }): void => {
    const el = customizeRef.current as PopoverElement | null
    if (el === null) return
    try {
      if (el.matches(':popover-open')) el.hidePopover()
      else {
        el.showPopover()
        if (event.detail === 0) el.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true })
      }
    } catch { /* popover unsupported here: submenu stays closed */ }
  }
  // Customize submenu dismissal: outside pointerdown and Escape close it
  // (Escape is intercepted so only the submenu closes, not the parent
  // popover); continuous checking stays open because the popover is manual.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      const el = customizeRef.current
      if (el === null || !el.matches(':popover-open')) return
      const target = event.target as Element
      if (el.contains(target) || target.closest('[data-cmc-nav-customize-toggle]') !== null) return
      closeCustomize(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      const el = customizeRef.current
      if (el === null || !el.matches(':popover-open')) return
      event.preventDefault()
      event.stopPropagation()
      closeCustomize(true)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
    // Dismissal reads refs only; subscribe once for the shell's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Ordinary-panel unpinning lives in the upstream in-memory pin store, so
  // reloads would forget every hidden panel. Persist the hidden-id list
  // under one key: restore it into setPinned in a layout effect (before
  // first paint, hence no flash), re-read it if the settings mirror seeds
  // localStorage after this mount (`cmc:settings-seeded`), and write back
  // every later observed unpinned change — from the native More menu, a
  // row's unpin button, or the customize list alike. The write-back is
  // gated on the restore having run and skips the value just restored, so
  // the store's initial empty list can never overwrite the persisted one.
  const [unpinnedRestored, setUnpinnedRestored] = useState(false)
  const unpinnedPersistedRef = useRef<string | null>(null)
  const applyPersistedUnpinned = (): string[] => {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(CMC_PANELS_UNPINNED_KEY) ?? '[]')
      if (!Array.isArray(parsed)) return []
      const ids = parsed.filter((id): id is string => typeof id === 'string' && id !== FIXED_PANEL_ID)
      for (const id of ids) setPinned(id, false)
      return ids
    } catch { return [] }
  }
  useLayoutEffect(() => {
    unpinnedPersistedRef.current = JSON.stringify(applyPersistedUnpinned())
    setUnpinnedRestored(true)
    // Restore once on mount; setPinned is a no-op for ids already unpinned.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    const onSeeded = (): void => { applyPersistedUnpinned() }
    window.addEventListener('cmc:settings-seeded', onSeeded)
    return () => { window.removeEventListener('cmc:settings-seeded', onSeeded) }
    // setPinned is stable for the shell's lifetime; subscribe once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    if (!unpinnedRestored) return
    const serialized = JSON.stringify(unpinned)
    if (serialized === unpinnedPersistedRef.current) return
    unpinnedPersistedRef.current = serialized
    try { localStorage.setItem(CMC_PANELS_UNPINNED_KEY, serialized) } catch { /* private mode: choice still applies for the session */ }
  }, [unpinned, unpinnedRestored])

  const toggleMore = (event: { currentTarget: HTMLButtonElement }): void => {
    const el = moreRef.current as PopoverElement | null
    if (el === null) return
    try {
      if (el.matches(':popover-open')) el.hidePopover()
      else el.showPopover({ source: event.currentTarget })
    } catch { /* popover unsupported here: the row set stays in the column flow */ }
  }
  const closeMore = (): void => {
    try { (moreRef.current as PopoverElement | null)?.hidePopover() } catch { /* already closed */ }
  }

  return {
    visibleIds,
    setEntryVisible,
    nativeMoreVisible,
    setNativeMoreVisible: setNativeMoreVisibleFlag,
    fixedPanelVisible,
    setFixedPanelVisible: setFixedPanelVisibleFlag,
    moreOpen,
    setMoreOpen,
    customizeOpen,
    setCustomizeOpen,
    moreRef,
    customizeRef,
    customizeToggleRef,
    moreAnchorName,
    moreId,
    customizeAnchorName,
    customizeId,
    toggleMore,
    closeMore,
    toggleCustomize,
    closeCustomize,
    // Shell pin-store passthrough for the customize list's ordinary panels;
    // the fixed panel never goes through it (see setFixedPanelVisible).
    setPinned,
  }
}

export type CmcSidebarNavState = ReturnType<typeof useCmcSidebarNav>

type IconComponent = (props: { size?: number }) => ReactNode
type TooltipComponent = (props: {
  label: string
  delayMs?: number
  disabled?: boolean
  children: ReactNode
}) => ReactNode

/** Primitives handed in by the sidebar shell (already required in its factory). */
export interface SidebarNavIcons {
  readonly Tooltip: TooltipComponent
  readonly IconGlobeOutlineRegular: IconComponent
  readonly IconUsersOutlineRegular: IconComponent
  readonly IconBranchOutlineRegular: IconComponent
  readonly IconDataOutlineRegular: IconComponent
  readonly IconApiOutlineRegular: IconComponent
  readonly IconClockOutlineRegular: IconComponent
  readonly IconEllipsisOutlineRegular: IconComponent
  readonly IconSlidersTwoOutlineRegular: IconComponent
}

/** Line icon for one shortcut entry, drawn in the row's fixed leading slot. */
function SidebarNavIcon({ id, size, icons }: { id: string; size: number; icons: SidebarNavIcons }) {
  const iconByEntry: Record<string, IconComponent> = {
    'cmc-assistant': icons.IconGlobeOutlineRegular,
    'cmc-huddle': icons.IconUsersOutlineRegular,
    'cmc-workflow-studio': icons.IconBranchOutlineRegular,
    'cmc-statistics': icons.IconDataOutlineRegular,
    'cmc-overview': icons.IconDataOutlineRegular,
    'cmc-model-accounts': icons.IconApiOutlineRegular,
    'cmc-activity': icons.IconClockOutlineRegular,
  }
  const Icon = iconByEntry[id]
  return Icon === undefined ? null : <Icon size={size} />
}

type SlotRenderer = (name: string, props: Record<string, unknown>, options?: Record<string, unknown>) => ReactNode

export interface SidebarNavPanel {
  readonly id: string
  readonly label: string
}

export interface CmcSidebarNavProps {
  readonly wide: boolean
  readonly nav: CmcSidebarNavState
  readonly panels: readonly SidebarNavPanel[]
  readonly unpinned: readonly string[]
  readonly activePanelId: string | undefined
  /** Opens a native panel (shell's tracked activation); pinning stays with the customize list. */
  readonly openPanel: (id: string) => void
  /** Native More launcher label, localized by the shell (`t('panels.more')`). */
  readonly moreLabel: string
  readonly renderSlot: SlotRenderer
  readonly renderFactorySlot: SlotRenderer
  readonly icons: SidebarNavIcons
}

/**
 * The shortcut nav element: always-visible rows, the「更多工具」button and
 * its popover (hidden entries stay mounted there; native-panel direct rows
 * for panels the native More cannot reach), and the「自定义侧边栏」submenu.
 * One mounted copy per plugin: the slot's `only` filter places it in the
 * main column or the popover, and its fallback marks unregistered rows,
 * which the nav CSS hides instead of leaving a dead icon row.
 */
export function CmcSidebarNav({
  wide, nav, panels, unpinned, activePanelId, openPanel, moreLabel, renderSlot, renderFactorySlot, icons,
}: CmcSidebarNavProps) {
  const { Tooltip, IconEllipsisOutlineRegular, IconSlidersTwoOutlineRegular } = icons
  const renderRow = (entry: SidebarNavEntry, keyPrefix = '') => (
    <div
      key={`${keyPrefix}${entry.id}`}
      data-cmc-nav-row
      data-cmc-nav-id={entry.id}
      title={wide ? undefined : entry.label}
    >
      <span data-cmc-nav-icon aria-hidden="true">
        <SidebarNavIcon id={entry.id} size={wide ? 16 : 18} icons={icons} />
      </span>
      {renderSlot('sidebar.footer.action', { wide }, { only: entry.id, fallback: <span data-cmc-nav-missing hidden /> })}
    </div>
  )

  return (
    <>
      <style>{NAV_CSS}</style>
      <nav data-cmc-nav data-cmc-nav-rail={wide ? undefined : true} aria-label="侧栏快捷入口">
        {CMC_NAV_ENTRIES.filter(entry => nav.visibleIds.includes(entry.id)).map(entry => renderRow(entry))}
        <Tooltip label="更多工具" delayMs={500} disabled={wide}>
          <button
            type="button"
            data-cmc-nav-more
            aria-label="更多工具"
            aria-expanded={nav.moreOpen}
            aria-controls={nav.moreId}
            style={{ anchorName: nav.moreAnchorName } as unknown as CSSProperties}
            onClick={nav.toggleMore}
          >
            <span aria-hidden="true"><IconEllipsisOutlineRegular size={wide ? 16 : 18} /></span>
            {wide && <span>更多工具</span>}
          </button>
        </Tooltip>
        <div
          key={nav.moreId}
          ref={(el) => {
            nav.moreRef.current = el
            if (!el || el.dataset.cmcNavInit === '1') return
            el.dataset.cmcNavInit = '1'
            el.setAttribute('popover', 'auto')
            el.addEventListener('toggle', () => {
              const open = el.matches(':popover-open')
              nav.setMoreOpen(open)
              if (!open) { nav.setCustomizeOpen(false); nav.closeCustomize(false) }
            })
          }}
          data-cmc-nav-more-popover
          id={nav.moreId}
          aria-label="更多工具"
          style={{ positionAnchor: nav.moreAnchorName } as unknown as CSSProperties}
          onClickCapture={(event) => {
            const target = event.target as Element
            if (target.closest('[data-cmc-nav-customize-toggle],[data-cmc-nav-customize]') !== null) return
            if (target.closest('button') !== null) nav.closeMore()
          }}
        >
          {panels
            .filter(({ id }) => id === FIXED_PANEL_ID ? !nav.fixedPanelVisible : !nav.nativeMoreVisible && unpinned.includes(id))
            .map(({ id, label }) => (
              <button
                key={id}
                type="button"
                data-cmc-nav-panel-row
                onClick={() => { openPanel(id) }}
              >
                <span aria-hidden="true">{renderFactorySlot('sidebar.panel.icon', { id, size: wide ? 16 : 18, active: id === activePanelId })}</span>
                {label}
              </button>
            ))}
          {CMC_NAV_ENTRIES.filter(entry => !nav.visibleIds.includes(entry.id)).map(entry => renderRow(entry, 'more-'))}
          <div data-cmc-nav-separator aria-hidden="true" />
          <button
            type="button"
            ref={nav.customizeToggleRef}
            data-cmc-nav-customize-toggle
            aria-expanded={nav.customizeOpen}
            aria-controls={nav.customizeId}
            style={{ anchorName: nav.customizeAnchorName } as unknown as CSSProperties}
            onClick={nav.toggleCustomize}
          >
            <span aria-hidden="true"><IconSlidersTwoOutlineRegular size={16} /></span>
            自定义侧边栏
          </button>
          <div
            key={nav.customizeId}
            ref={(el) => {
              nav.customizeRef.current = el
              if (!el || el.dataset.cmcNavCustomizeInit === '1') return
              el.dataset.cmcNavCustomizeInit = '1'
              el.setAttribute('popover', 'auto')
              el.addEventListener('toggle', () => {
                const open = el.matches(':popover-open')
                nav.setCustomizeOpen(open)
                if (!open && el.contains(document.activeElement)) {
                  nav.customizeToggleRef.current?.focus({ preventScroll: true })
                }
              })
            }}
            data-cmc-nav-customize
            data-cmc-nav-customize-popover
            id={nav.customizeId}
            aria-label="自定义侧边栏"
            style={{ positionAnchor: nav.customizeAnchorName } as unknown as CSSProperties}
          >
            {CMC_NAV_ENTRIES.map(entry => (
              <label key={entry.id} data-cmc-nav-customize-row>
                <input
                  type="checkbox"
                  checked={nav.visibleIds.includes(entry.id)}
                  onChange={(event) => { nav.setEntryVisible(entry.id, event.currentTarget.checked) }}
                />
                {entry.label}
              </label>
            ))}
            <div data-cmc-nav-separator aria-hidden="true" />
            {panels.map(({ id, label }) => (
              <label key={id} data-cmc-nav-customize-row>
                <input
                  type="checkbox"
                  checked={id === FIXED_PANEL_ID ? nav.fixedPanelVisible : !unpinned.includes(id)}
                  onChange={(event) => {
                    if (id === FIXED_PANEL_ID) nav.setFixedPanelVisible(event.currentTarget.checked)
                    else nav.setPinned(id, event.currentTarget.checked)
                  }}
                />
                {label}
              </label>
            ))}
            <label data-cmc-nav-customize-row>
              <input
                type="checkbox"
                checked={nav.nativeMoreVisible}
                onChange={(event) => { nav.setNativeMoreVisible(event.currentTarget.checked) }}
              />
              {moreLabel}
            </label>
          </div>
        </div>
      </nav>
    </>
  )
}
