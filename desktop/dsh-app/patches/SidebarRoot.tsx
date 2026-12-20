/**
 * Sidebar shell: column geometry and global panel navigation.
 * Collapse is a slide plus crossfade:
 * content freezes at its expanded width (inline style) and fades out in place
 * while the sliding column (AppFrame grid tracks) clips it — nothing reflows
 * mid-slide. At settle the wide-only content unmounts and the upper
 * controls enter the 56px rail from the same horizontal offset (one icon each,
 * same top-down order) on one fade that ends with the slide. The bottom-pinned
 * settings control only fades. The workspace/session browsing region between
 * global panel rows and the foot is the `sidebar.workspaces` registrant's,
 * and the foot holds only `sidebar.settings`; the `sidebar.footer.action`
 * registrants (the CMC plugins) render in the single-column shortcut nav
 * above the workspaces instead of the foot, one entry at a time through the
 * slot's `only` filter: entries chosen as always-visible keep a row here and
 * the rest stay mounted inside the native-popover「更多工具」浮层, whose
 *「自定义侧边栏」勾选列表决定常显集合并存本机. The same customize list also
 * toggles the native panels above and the native「更多」launcher itself:
 * ordinary panels go through the existing unpinned/setPinned (whose store
 * is memory-only, so the hidden-id list is persisted under one key,
 * restored into setPinned in a layout effect before first paint, re-read
 * when the settings mirror seeds late, and written back on every observed
 * unpinned change from any entry — never letting the initial empty list
 * overwrite the restored one), while the
 * fixed panel (the「插件」panel, which upstream pinning refuses to unpin)
 * uses its own remembered visibility, and the launcher's visibility is
 * likewise persisted separately — both recoverable from the same list while
 * hidden, and hiding the launcher does not unregister
 * `sidebar.panellist.actions`. A hidden fixed panel still enters the native
 * More entries with pinned=false (the entry menu lists only unpinned
 * panels), so More can open it and pin it back through the wrapper below,
 * which routes the fixed id to its own setter instead of the upstream
 * pin store. Hidden native panels also get direct rows at the top of the
 * CMC more-tools popover — the fixed panel whenever it is hidden, the
 * others when the native More launcher is hidden — opening through the
 * same openPanel without re-pinning (the customize checkboxes below
 * still restore them). When no native row remains visible the panel
 * list nav unmounts entirely, leaving no empty gap. The shell
 * hands them the wide flag (plus an expand request callback for the browser).
 * Through the browser's hookContext, the shell also hands it the scroller hook
 * that continues wheel scrolling over the sidebar viewport into its list.
 *
 * The column also owns whether the scroll regions nested in it draw a
 * scrollbar at all: the shell tracks the pointer and rebinds ui-theme's
 * scrollbar indirection away while it is elsewhere, so a list the user is not
 * pointing at carries no bar.
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import clsx from 'clsx'
import {
  FishLogo, IconApiOutlineRegular, IconAppsAddOutlineRegular, IconBranchOutlineRegular, IconClockOutlineRegular, IconDataOutlineRegular, IconEllipsisOutlineRegular, IconGlobeOutlineRegular, IconNewChatOutlineMedium, IconNewChatOutlineRegular,
  IconPanelLeftOutlineRegular, IconPinFillRegular, IconSlidersTwoOutlineRegular, IconUsersOutlineRegular, focusWithoutRing, isBehindModal, isDarwinDesktop, Menu, ShortcutKeys, Toast,
  Tooltip, useModalLayer, writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsRenderFactories, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  SidebarPanelActionsOwnerProps, SidebarPanelMetadata, SidebarRootComponentProps, SidebarRootInjected, SidebarSectionHookContext,
  SidebarSectionOwnerProps,
} from './contract/slots.ts'
import { FIXED_PANEL_ID } from './panel-pins.ts'
import { createScrollHandoff } from './scroll-handoff.ts'
import css from './SidebarRoot.module.css'

/** Wide-content unmount delay; matches the 150ms wide-content fade-out. */
const COLLAPSE_SETTLE_MS = 150

/**
 * How long the column's scrollbars stay drawn after the pointer leaves it.
 * The bar is a pointer affordance here, and hiding it on the leave event
 * itself makes it blink out while the pointer is only crossing the column's
 * edge — on the way to the conversation, or around a portalled menu.
 */
const SCROLLBAR_LINGER_MS = 2000

/** Format complete-build metadata for the local brand badge. */
function localBuildVersion(): string | undefined {
  const version = process.env.DSH_CLIENT_VERSION
  if (version === undefined) return undefined
  const commit = process.env.DSH_CLIENT_COMMIT_HASH
  return version
    + (commit === undefined ? '' : `-${commit}`)
    + (process.env.DSH_CLIENT_GIT_DIRTY === 'true' ? '-dirty' : '')
}

/* CMC shortcut nav entries: the `sidebar.footer.action` registrants, in nav
 * order. Each renders through the slot's `only` filter so the shell can place
 * exactly one mounted copy per plugin (main rows or the 更多浮层). */
const CMC_NAV_ENTRIES: ReadonlyArray<{ id: string; label: string }> = [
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

/** Line icon for one shortcut entry, drawn in the row's fixed leading slot. */
function CmcNavIcon({ id, size }: { id: string; size: number }) {
  switch (id) {
    case 'cmc-assistant': return <IconGlobeOutlineRegular size={size} />
    case 'cmc-huddle': return <IconUsersOutlineRegular size={size} />
    case 'cmc-workflow-studio': return <IconBranchOutlineRegular size={size} />
    case 'cmc-statistics':
    case 'cmc-overview': return <IconDataOutlineRegular size={size} />
    case 'cmc-model-accounts': return <IconApiOutlineRegular size={size} />
    case 'cmc-activity': return <IconClockOutlineRegular size={size} />
    default: return null
  }
}

/** Native More launcher visibility from this machine; shown unless explicitly hidden. */
function readCmcNativeMoreVisible(): boolean {
  try { return localStorage.getItem(CMC_NATIVE_MORE_VISIBLE_KEY) !== '0' } catch { return true }
}

/** Fixed (plugins) panel visibility; upstream pinning never unpins it, so this is CMC-owned. */
function readCmcFixedPanelVisible(): boolean {
  try { return localStorage.getItem(CMC_FIXED_PANEL_VISIBLE_KEY) !== '0' } catch { return true }
}

/** Always-visible shortcut ids from this machine; unknown ids drop out. */
function readCmcNavVisible(): string[] {
  try {
    const raw = localStorage.getItem(CMC_NAV_VISIBLE_KEY)
    if (raw === null) return [...CMC_NAV_DEFAULT_VISIBLE]
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed)
      ? CMC_NAV_ENTRIES.map(entry => entry.id).filter(id => parsed.includes(id) || (id === 'cmc-statistics' && parsed.includes('cmc-usage')))
      : [...CMC_NAV_DEFAULT_VISIBLE]
  } catch { return [...CMC_NAV_DEFAULT_VISIBLE] }
}

type PanelRowProps =
  Pick<SidebarPanelMetadata, 'id' | 'label'>
  & Pick<SidebarSectionOwnerProps, 'wide'>
  & Pick<PropsRuntime<'sidebar'>, 'usePanelInfo'>
  & Pick<InjectFace<SidebarRootInjected>, 'selectPanel' | 'trackEntryClick' | 'setPinned'>
  & { readonly unpinLabel: string; readonly unpinTooltip: string; readonly canUnpin: boolean }
  & PropsRenderFactories

/** Analytics category of an official panel; other panels are never reported. */
function officialEntry(id: string): 'plugin' | 'cron' | undefined {
  if (id === 'plugins') return 'plugin'
  return id === 'schedules' ? 'cron' : undefined
}

/** Each panel row subscribes only to its own selection state. */
function PanelRow({
  id, label, wide, unpinLabel, unpinTooltip, canUnpin, usePanelInfo, selectPanel, setPinned, trackEntryClick, renderFactorySlot,
}: PanelRowProps) {
  const active = usePanelInfo(info => info.activePanelId === id)
  return (
    <div className={clsx(css.panelEntry, wide && css.panelEntryWide, active && css.panelEntryActive)}>
      <Tooltip label={label} delayMs={500} disabled={wide}>
        <button
          type="button"
          className={css.panelRow}
          aria-label={label}
          aria-current={active ? 'page' : undefined}
          onClick={() => {
            const entry = officialEntry(id)
            if (entry !== undefined) trackEntryClick({ menu_name: entry, position: 'sidebar' })
            selectPanel(id)
          }}
        >
          <span className={css.panelGlyph} aria-hidden="true">
            {renderFactorySlot('sidebar.panel.icon', { id, size: wide ? 16 : 18, active })}
          </span>
          {wide && (
            <span className={clsx(css.panelTitle, css.wide)}>
              {label}
            </span>
          )}
        </button>
      </Tooltip>
      {wide && canUnpin && <Tooltip label={unpinTooltip} side="bottom" align="end" delayMs={500} portal>
        <button type="button" className={css.panelUnpin} aria-label={unpinLabel} onClick={(event) => {
          // Unpin is rendered only while this navigation also renders More.
          const navigation = event.currentTarget.closest('nav') as HTMLElement
          const more = navigation.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement | null
          if (more !== null) focusWithoutRing(more)
          setPinned(id, false)
        }}>
          <IconPinFillRegular size={14} />
        </button>
      </Tooltip>}
    </div>
  )
}

type PanelMoreMenuProps =
  Pick<SidebarSectionOwnerProps, 'wide'>
  & Omit<SidebarPanelActionsOwnerProps, 'onDismiss'>
  & PropsRenderSlots<'sidebar.panellist.actions'>
  & Pick<InjectFace<SidebarRootInjected>, 'trackEntryClick'>
  & { readonly label: string }

/** The panel list's More launcher: a panel-row button whose menu rows come from `sidebar.panellist.actions`. */
function PanelMoreMenu({ wide, label, entries, onOpen, onPinnedChange, trackEntryClick, renderSlot }: PanelMoreMenuProps) {
  const [open, setOpen] = useState(false)
  const onDismiss = (): void => { setOpen(false) }
  return (
    <Menu open={open} onClose={onDismiss} portal autoFocus className={css.moreAnchor} listClassName={css.moreMenu}
      anchor={(
        <Tooltip label={label} delayMs={500} disabled={wide}>
          <button type="button" className={css.panelRow} aria-label={label} aria-haspopup="menu" aria-expanded={open}
            onClick={() => {
              trackEntryClick({ menu_name: 'more', position: 'sidebar' })
              setOpen(value => !value)
            }}>
            <span className={css.panelGlyph} aria-hidden="true"><IconAppsAddOutlineRegular size={wide ? 16 : 18} /></span>
            {wide && <span className={clsx(css.panelTitle, css.wide)}>{label}</span>}
          </button>
        </Tooltip>
      )}>
      {renderSlot('sidebar.panellist.actions', { entries, onOpen, onPinnedChange, onDismiss })}
    </Menu>
  )
}

/**
 * Render the sidebar column shell.
 * @param props - composed slot props (runtime share + injected callbacks, contract/slots.ts).
 * @returns the sidebar element tree.
 */
export function SidebarRoot({
  collapsed,
  width,
  drawer,
  startSession,
  toggleSidebar,
  selectPanel,
  setPinned,
  trackEntryClick,
  useRemoteAccess,
  usePanels,
  useEntryPins,
  useEntryActions,
  useShortcuts,
  usePanelInfo,
  t,
  renderSlot,
  renderFactorySlot,
}: SidebarRootComponentProps) {
  const panels = usePanels(snapshot => snapshot)
  const unpinned = useEntryPins(ids => ids)
  const activePanelId = usePanelInfo(info => info.activePanelId)
  const hasEntryActions = useEntryActions(registered => registered)
  const shortcut = useShortcuts(rows => rows.find(row => row.id === 'sidebar.left.toggle'))
  const newShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.new'))
  // A page whose access snapshot excludes starting a Session offers no New Session affordance.
  const canStartSession = useRemoteAccess('session/create')
  const toggleLabel = collapsed ? t('toggle.open') : t('toggle.collapse')
  // Wide content stays mounted while the collapse animates (fading via
  // .collapsed .wide), unmounts at settle, and remounts right away on expand.
  // A closed drawer retains its content with the rail phase already settled.
  const [settled, setSettled] = useState(collapsed)
  useEffect(() => {
    if (drawer || !collapsed) { setSettled(collapsed); return }
    const timer = window.setTimeout(() => { setSettled(true) }, COLLAPSE_SETTLE_MS)
    return () => { window.clearTimeout(timer) }
  }, [collapsed, drawer])
  const windowsTitlebar = document.documentElement.hasAttribute('data-windows-titlebar')
  const wide = drawer || (windowsTitlebar ? !collapsed : !collapsed || !settled)
  const [scrollHandoff] = useState(createScrollHandoff)
  const sectionHookContext = useMemo<SidebarSectionHookContext>(
    () => ({ useSectionScroller: scrollHandoff.useSectionScroller }), [scrollHandoff],
  )
  // The Windows titlebar hosts the New Session controls while the sidebar is collapsed.
  const openNewSession = (): void => {
    trackEntryClick({ menu_name: 'new_session', position: windowsTitlebar && collapsed ? 'titlebar' : 'sidebar' })
    startSession()
  }
  // The Windows caption menus occupy the strip to the right of these controls
  // (that is what --dsh-windows-menu-start reserves), so a right-side bubble
  // lands under their text. Below the caption is the only clear side.
  const captionTooltipSide = windowsTitlebar ? 'bottom' : 'right'
  // Freeze the content at its expanded width while it fades out (collapsed
  // && wide): the sliding column then clips it instead of reflowing it. The
  // rail layout (.collapsed styles) only applies once the fade settles.
  const lastWideWidth = useRef(width)
  if (drawer || !collapsed) lastWideWidth.current = width

  // A closed drawer returns to the static rail; only a live collapse fades it in.
  const animateRail = useRef(!collapsed)
  if (drawer || !collapsed) animateRail.current = !collapsed

  // Scrollbars in the column follow the pointer (.quietBars rebinds them
  // away): drawn while it is inside, and for SCROLLBAR_LINGER_MS after it
  // leaves. A pointer that returns within that window cancels the pending
  // hide rather than restarting from a hidden bar.
  const column = useRef<HTMLDivElement>(null)
  const sidebarFocus = useRef<Element | null>(null)
  useModalLayer(column, drawer && !collapsed, toggleSidebar)
  useLayoutEffect(() => {
    if (!collapsed) return
    const controlled = sidebarFocus.current?.getAttribute('aria-controls')?.split(/\s+/) ?? []
    const ownsMenuFocus = controlled.some(id => document.getElementById(id)?.contains(document.activeElement))
    if (sidebarFocus.current !== document.activeElement && !ownsMenuFocus) return
    const opener = drawer
      ? column.current?.ownerDocument.querySelector<HTMLElement>('[data-sidebar-opener]')
      : column.current?.querySelector<HTMLElement>('[data-sidebar-toggle]')
    if (opener != null && !isBehindModal(opener)) focusWithoutRing(opener, { preventScroll: true })
  }, [drawer, collapsed])
  const [pointerInside, setPointerInside] = useState(false)
  const lingerTimer = useRef<number | undefined>(undefined)
  const armLinger = (): void => {
    if (lingerTimer.current !== undefined) return
    lingerTimer.current = window.setTimeout(() => {
      lingerTimer.current = undefined
      setPointerInside(false)
    }, SCROLLBAR_LINGER_MS)
  }
  const cancelLinger = (): void => {
    window.clearTimeout(lingerTimer.current)
    lingerTimer.current = undefined
  }
  // Leaving is decided by the column's BOX, not by DOM containment, and only
  // while the bars are drawn. ui-settings renders its full-viewport panel as a
  // fixed-position DESCENDANT of this column, so a pointer moved onto that
  // panel — or onto the conversation once it closes — fires no `pointerleave`
  // here, and the bars would stay drawn over a column nobody is pointing at.
  // The element's own leave stays as the one signal geometry cannot give: a
  // pointer that leaves the window emits no further moves.
  useEffect(() => {
    if (!pointerInside) return
    const onMove = (event: PointerEvent): void => {
      const rect = column.current?.getBoundingClientRect()
      /* v8 ignore next -- the listener only exists while the column is mounted and revealed. */
      if (rect === undefined) return
      const inside = event.clientX >= rect.left && event.clientX < rect.right
        && event.clientY >= rect.top && event.clientY < rect.bottom
      if (inside) cancelLinger()
      else armLinger()
    }
    document.addEventListener('pointermove', onMove)
    return () => {
      document.removeEventListener('pointermove', onMove)
      cancelLinger()
    }
  }, [pointerInside])

  const buildVersion = localBuildVersion()
  // The local-build fallbacks copy the badge text; the brand button below
  // skips New Session for clicks inside them. The click still bubbles, so
  // document-level outside-click listeners see it.
  // Each successful copy bumps the key so a repeated copy replays the toast.
  const [copiedToast, setCopiedToast] = useState<number | null>(null)
  // Shortcut nav: always-visible entries keep a main row; the rest stay
  // mounted in the 更多工具 popover (hidden, not unmounted, so plugin state and
  // open panels survive closing it and collapsing to the rail). The visible
  // set is remembered on this machine; defaults are the first three entries.
  // The native More launcher has its own remembered visibility; it only gates
  // the launcher row, never the panellist-actions registration. The fixed
  // (plugins) panel likewise has its own: upstream pinning refuses to unpin
  // it, so its row is gated here instead of through unpinned/setPinned.
  const [cmcNavVisible, setCmcNavVisible] = useState<string[]>(readCmcNavVisible)
  const [cmcNativeMoreVisible, setCmcNativeMoreVisible] = useState(readCmcNativeMoreVisible)
  const [cmcFixedPanelVisible, setCmcFixedPanelVisible] = useState(readCmcFixedPanelVisible)
  const [cmcNavMoreOpen, setCmcNavMoreOpen] = useState(false)
  const [cmcNavCustomizeOpen, setCmcNavCustomizeOpen] = useState(false)
  const cmcNavMoreRef = useRef<HTMLDivElement>(null)
  const cmcNavUid = useId().replaceAll(':', '')
  const cmcNavAnchorName = `--cmc-nav-more-${cmcNavUid}`
  const cmcNavMoreId = `cmc-nav-more-${cmcNavUid}`
  // 「自定义侧边栏」二级浮层：?? auto popover 锚在开关行右侧（窄视口向左翻，
  // 见 NAV_CSS 同步样式），连续勾选不关闭；点外侧/Esc 收起并回焦开关行，
  // 与 patches/manage-group.mjs 的 CMC_CUSTOMIZE_POPOVER_STATE_TO 同形。
  const cmcNavCustomizeRef = useRef<HTMLDivElement>(null)
  const cmcNavCustomizeToggleRef = useRef<HTMLButtonElement>(null)
  const cmcNavCustomizeAnchorName = `--cmc-nav-customize-${cmcNavUid}`
  const cmcNavCustomizeId = `cmc-nav-customize-${cmcNavUid}`
  const closeCmcNavCustomize = (focusToggle: boolean): void => {
    try { (cmcNavCustomizeRef.current as unknown as { hidePopover: () => void } | null)?.hidePopover() } catch { /* already closed */ }
    if (focusToggle) cmcNavCustomizeToggleRef.current?.focus({ preventScroll: true })
  }
  const toggleCmcNavCustomize = (event: { detail: number }): void => {
    const el = cmcNavCustomizeRef.current
    if (el === null) return
    try {
      if (el.matches(':popover-open')) el.hidePopover()
      else {
        ;(el as unknown as { showPopover: () => void }).showPopover()
        if (event.detail === 0) el.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true })
      }
    } catch { /* popover unsupported here: submenu stays closed */ }
  }
  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      const el = cmcNavCustomizeRef.current
      if (el === null || !el.matches(':popover-open')) return
      const target = event.target as Element
      if (el.contains(target) || target.closest('[data-cmc-nav-customize-toggle]') !== null) return
      closeCmcNavCustomize(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      const el = cmcNavCustomizeRef.current
      if (el === null || !el.matches(':popover-open')) return
      event.preventDefault()
      event.stopPropagation()
      closeCmcNavCustomize(true)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
    // Submenu dismissal reads refs only; subscribe once for the shell's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const setCmcNavEntryVisible = (id: string, visible: boolean): void => {
    const next = CMC_NAV_ENTRIES.map(entry => entry.id)
      .filter(entryId => entryId === id ? visible : cmcNavVisible.includes(entryId))
    setCmcNavVisible(next)
    try { localStorage.setItem(CMC_NAV_VISIBLE_KEY, JSON.stringify(next)) } catch { /* private mode: choice still applies for the session */ }
  }
  const setCmcNativeMoreVisibility = (visible: boolean): void => {
    setCmcNativeMoreVisible(visible)
    try { localStorage.setItem(CMC_NATIVE_MORE_VISIBLE_KEY, visible ? '1' : '0') } catch { /* private mode: choice still applies for the session */ }
  }
  const setCmcFixedPanelVisibility = (visible: boolean): void => {
    setCmcFixedPanelVisible(visible)
    try { localStorage.setItem(CMC_FIXED_PANEL_VISIBLE_KEY, visible ? '1' : '0') } catch { /* private mode: choice still applies for the session */ }
  }
  // Ordinary-panel unpinning lives in the upstream in-memory pin store, so
  // reloads would forget every hidden panel. Persist the hidden-id list
  // under one key: restore it into setPinned in a layout effect (before
  // first paint, hence no flash), re-read it if the settings mirror seeds
  // localStorage after this mount (`cmc:settings-seeded`, e.g. on a new
  // preview port), and write back every later observed unpinned change —
  // from the native More menu, a row's unpin button, or the customize
  // list alike, since all three mutate the same store this shell already
  // subscribes to. The write-back is gated on the restore having run and
  // skips the value just restored, so the store's initial empty list can
  // never overwrite the persisted one.
  const [cmcUnpinnedRestored, setCmcUnpinnedRestored] = useState(false)
  const cmcUnpinnedPersistedRef = useRef<string | null>(null)
  const cmcApplyPersistedUnpinned = (): string[] => {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(CMC_PANELS_UNPINNED_KEY) ?? '[]')
      if (!Array.isArray(parsed)) return []
      const ids = parsed.filter((id): id is string => typeof id === 'string' && id !== FIXED_PANEL_ID)
      for (const id of ids) setPinned(id, false)
      return ids
    } catch { return [] }
  }
  useLayoutEffect(() => {
    cmcUnpinnedPersistedRef.current = JSON.stringify(cmcApplyPersistedUnpinned())
    setCmcUnpinnedRestored(true)
    // Restore once on mount; setPinned is a no-op for ids already unpinned.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    const onSeeded = (): void => { cmcApplyPersistedUnpinned() }
    window.addEventListener('cmc:settings-seeded', onSeeded)
    return () => { window.removeEventListener('cmc:settings-seeded', onSeeded) }
    // setPinned is stable for the shell's lifetime; subscribe once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    if (!cmcUnpinnedRestored) return
    const serialized = JSON.stringify(unpinned)
    if (serialized === cmcUnpinnedPersistedRef.current) return
    cmcUnpinnedPersistedRef.current = serialized
    try { localStorage.setItem(CMC_PANELS_UNPINNED_KEY, serialized) } catch { /* private mode: choice still applies for the session */ }
  }, [unpinned, cmcUnpinnedRestored])
  const toggleCmcNavMore = (event: { currentTarget: HTMLButtonElement }): void => {
    const el = cmcNavMoreRef.current
    if (el === null) return
    try {
      if (el.matches(':popover-open')) el.hidePopover()
      else (el as unknown as { showPopover: (opts: { source: HTMLButtonElement }) => void }).showPopover({ source: event.currentTarget })
    } catch { /* popover unsupported here: the row set stays in the column flow */ }
  }
  const closeCmcNavMore = (): void => {
    try { cmcNavMoreRef.current?.hidePopover() } catch { /* already closed */ }
  }
  // One mounted copy per plugin entry: the leading icon overlays the row's
  // leading slot (pointer-transparent, so the plugin button owns the click)
  // and the slot's fallback marks rows whose plugin is not registered, which
  // the nav CSS hides instead of leaving a dead icon row.
  const renderCmcNavRow = (entry: { id: string; label: string }, keyPrefix = '') => (
    <div
      key={`${keyPrefix}${entry.id}`}
      data-cmc-nav-row
      data-cmc-nav-id={entry.id}
      title={wide ? undefined : entry.label}
    >
      <span data-cmc-nav-icon aria-hidden="true"><CmcNavIcon id={entry.id} size={wide ? 16 : 18} /></span>
      {renderSlot('sidebar.footer.action', { wide }, { only: entry.id, fallback: <span data-cmc-nav-missing hidden /> })}
    </div>
  )
  // Native panel activation shared by the native More menu and the CMC
  // more-tools popover direct rows: track, look the panel up, select it.
  // Opens only — pinning back stays with the customize checkboxes.
  const openPanel = (id: string): void => {
    const entry = officialEntry(id)
    if (entry !== undefined) trackEntryClick({ menu_name: entry, position: 'sidebar_more' })
    const panel = panels.find(candidate => candidate.id === id)
    if (panel !== undefined) selectPanel(panel.id)
  }
  const copyVersion = (version: string) => (): void => {
    void writeClipboard(version).then((ok) => {
      if (ok) setCopiedToast(seq => (seq ?? 0) + 1)
    })
  }

  const darwinDesktop = isDarwinDesktop()
  // Rail resting state is the whale mark; hovering swaps in the panel icon
  // (the expand affordance, figma sidebar-hover flow). Expanded it is a plain
  // panel icon.
  const toggle = (
    <Tooltip label={toggleLabel} shortcutKeys={shortcut?.keys} delayMs={500} side={captionTooltipSide} portal={drawer}>
      <button
        data-sidebar-toggle
        data-modal-autofocus={drawer || undefined}
        type="button"
        className={clsx(css.iconButton, css.toggle)}
        aria-label={toggleLabel}
        aria-keyshortcuts={shortcut?.aria}
        onClick={() => { toggleSidebar() }}
      >
        {!wide && !windowsTitlebar && (
          <span className={css.railMark} aria-hidden="true">
            {renderSlot('sidebar.brand.mark', { size: 24 }, { fallback: <FishLogo size={24} /> })}
          </span>
        )}
        {/* Rail icons render at 18 (figma rail spec); expanded keeps the glyph-native sizes. */}
        <IconPanelLeftOutlineRegular className={css.panelIcon} size={wide || windowsTitlebar ? 16 : 18} />
        {!wide && renderSlot('sidebar.toggle.badge', {})}
      </button>
    </Tooltip>
  )

  return (
    <div
      ref={column}
      onFocusCapture={(event) => { sidebarFocus.current = event.target }}
      role={drawer ? 'dialog' : undefined}
      data-shortcut-modal={drawer ? 'sidebar' : undefined}
      aria-modal={drawer && !collapsed ? true : undefined}
      aria-label={drawer ? t('navigation.label') : undefined}
      tabIndex={drawer ? -1 : undefined}
      className={clsx(
        css.root, !wide && css.collapsed, !wide && animateRail.current && css.railIn,
        !drawer && collapsed && wide && css.fading, !pointerInside && css.quietBars,
      )}
      style={wide ? { width: !drawer && collapsed ? lastWideWidth.current : width } : undefined}
      onPointerEnter={() => {
        cancelLinger()
        setPointerInside(true)
      }}
      onPointerLeave={() => { armLinger() }}
    >
      {/* macOS hiddenInset titlebar: the strip shares the row with the
          traffic lights and keeps the toggle at the sidebar's top-right. */}
      {darwinDesktop && <div className={css.topStrip} data-window-drag>{toggle}</div>}
      <div className={css.logoRow} data-window-drag>
        {/* Expanded, the brand doubles as a New Session shortcut while the
            access snapshot allows `session/create` — except on
            macOS, where it stays part of the logo row's window-drag surface
            (a button would subtract itself through the global no-drag rule);
            the collapsed rail's logo is the expand toggle below instead.
            Mouse clicks on the local-build fallbacks copy the version instead. */}
        {wide && (() => {
          const identity = (
            <span className={css.brandIdentity}>
              <span className={css.brandMark} aria-hidden="true">
                {renderSlot('sidebar.brand.mark', { size: 24 }, {
                  fallback: buildVersion === undefined
                    ? <FishLogo size={24} />
                    : <span className={css.copyVersion} data-copy-version onClick={copyVersion(buildVersion)}><FishLogo size={24} /></span>,
                })}
              </span>
              <span className={css.brandName}>
                {renderSlot('sidebar.brand.name', {}, {
                  fallback: buildVersion === undefined
                    ? <span className={css.fallbackBrandName}>{t('brand.localBuild')}</span>
                    : (
                      <span className={clsx(css.localBuildBrand, css.copyVersion)} data-copy-version onClick={copyVersion(buildVersion)}>
                        <span className={css.localBuildTitle}>{t('brand.localBuild')}</span>
                        <span className={css.buildVersion}>{buildVersion}</span>
                      </span>
                    ),
                })}
              </span>
            </span>
          )
          return darwinDesktop || !canStartSession
            ? <span className={clsx(css.brand, css.wide)}>{identity}</span>
            : (
              <button
                type="button"
                className={clsx(css.brand, css.wide)}
                aria-label={t('session.new.label')}
                aria-keyshortcuts={newShortcut?.aria}
                onClick={(event) => {
                  if ((event.target as Element).closest('[data-copy-version]') !== null) return
                  openNewSession()
                }}
              >
                {identity}
              </button>
            )
        })()}
        {!darwinDesktop && toggle}
      </div>

      {/* The label fades before the hover/focus shortcut, including on translucent backgrounds. */}
      {canStartSession && (
        <Tooltip label={t('session.new.label')} shortcutKeys={newShortcut?.keys} delayMs={500} side={captionTooltipSide} disabled={wide}>
          <button
            type="button"
            className={css.newSession}
            aria-label={t('session.new.label')}
            aria-keyshortcuts={newShortcut?.aria}
            onClick={openNewSession}
          >
            <span className={css.newSessionLabelMask}><span className={css.newSessionContent}>
              {wide
                ? <IconNewChatOutlineMedium size={14} />
                : <IconNewChatOutlineRegular size={windowsTitlebar ? 16 : 18} />}
              {wide && <span className={clsx(css.newSessionLabel, css.wide)}>{t('session.new')}</span>}
            </span></span>
            {wide && newShortcut !== undefined && newShortcut.keys.length > 0 && <span className={css.newSessionShortcut} aria-hidden="true">
              <ShortcutKeys keys={newShortcut.keys} />
            </span>}
          </button>
        </Tooltip>
      )}

      <div className={css.scrollRegion}>
        <div
          ref={scrollHandoff.bindViewportRef}
          className={css.scrollArea}
          data-sidebar-scrollport={wide ? '' : undefined}
        >
          {/* The nav unmounts when every native row is off (all panels hidden
              and the More launcher hidden/absent), so its margin leaves no
              empty gap. Unpinned panels stay hidden even without entry
              actions: the CMC customize list below is the always-present
              recovery path (ordinary panels toggle the same
              unpinned/setPinned; the fixed plugins panel toggles its own
              remembered visibility above). */}
          {panels.length > 0 && (panels.some(({ id }) => id === FIXED_PANEL_ID ? cmcFixedPanelVisible : !unpinned.includes(id)) || (hasEntryActions && cmcNativeMoreVisible)) && (
            <nav className={css.panelList} aria-label={t('panels.label')}>
              {panels.filter(({ id }) => id === FIXED_PANEL_ID ? cmcFixedPanelVisible : !unpinned.includes(id)).map(({ id, label }) => (
                <PanelRow
                  key={id}
                  id={id}
                  label={label}
                  wide={wide}
                  unpinLabel={t('panels.unpin', { name: label })}
                  unpinTooltip={t('panels.unpinTooltip')}
                  canUnpin={hasEntryActions && cmcNativeMoreVisible && id !== FIXED_PANEL_ID}
                  setPinned={setPinned}
                  usePanelInfo={usePanelInfo}
                  selectPanel={selectPanel}
                  trackEntryClick={trackEntryClick}
                  renderFactorySlot={renderFactorySlot}
                />
              ))}
              {hasEntryActions && cmcNativeMoreVisible && (
                <PanelMoreMenu
                  wide={wide}
                  label={t('panels.more')}
                  entries={panels.map(({ id, label }) => ({ id, label, pinned: id === FIXED_PANEL_ID ? cmcFixedPanelVisible : !unpinned.includes(id), active: id === activePanelId }))}
                  onOpen={openPanel}
                  onPinnedChange={(id, pinned) => {
                    if (id === FIXED_PANEL_ID) setCmcFixedPanelVisibility(pinned)
                    else setPinned(id, pinned)
                  }}
                  trackEntryClick={trackEntryClick}
                  renderSlot={renderSlot}
                />
              )}
            </nav>
          )}
          <>
            {/* Shortcut nav (Codex-style single column): rows match the panel
                rows (36px/22px/hover/focus); the 更多浮层 is a native popover
                so hidden plugins stay mounted. 与 patches/manage-group.mjs
                的 NAV_CSS 保持一致。 */}
            <style>{`div:has(>[data-cmc-nav]){grid-template-rows:8px max-content max-content max-content}[data-cmc-nav]{grid-area:3/2;display:flex;flex-direction:column;gap:2px;flex:none;margin-bottom:8px}[data-cmc-nav-row]{position:relative;display:flex;align-items:center;box-sizing:border-box;min-height:36px;border-inline:var(--dsh-sidebar-paint-inset,3px) solid transparent;border-radius:var(--dsw-radius-md);color:var(--dsw-alias-label-primary)}@media(hover:hover){[data-cmc-nav-row]:hover{background-color:var(--dsw-alias-interactive-bg-hover)}}[data-cmc-nav-row]:has(>[data-slot] [data-cmc-nav-missing]){display:none}[data-cmc-nav-icon]{position:absolute;left:calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px));top:50%;transform:translateY(-50%);width:16px;height:16px;display:inline-flex;align-items:center;justify-content:center;pointer-events:none}[data-cmc-nav-row]>[data-slot]>*{flex:1;min-width:0}[data-cmc-nav-row]>[data-slot] button{display:flex!important;align-items:center!important;gap:4px!important;width:100%!important;box-sizing:border-box!important;min-height:36px!important;padding:7px calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px)) 7px calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px) + 16px + var(--dsh-sidebar-label-gap,6px))!important;border:none!important;background:transparent!important;color:inherit!important;font:inherit!important;line-height:22px!important;text-align:left!important;white-space:nowrap!important;cursor:pointer!important}[data-cmc-nav-row]>[data-slot] button:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}[data-cmc-nav-row]>[data-slot] button[aria-expanded="true"]{background-color:var(--dsw-alias-interactive-bg-hover)!important}[data-cmc-nav-row]>[data-slot] button>span:first-child[style*="border-radius: 50%"]{display:none}[data-cmc-nav-more],[data-cmc-nav-customize-toggle],[data-cmc-nav-panel-row]{display:flex;align-items:center;gap:var(--dsh-sidebar-label-gap,6px);width:100%;box-sizing:border-box;min-height:36px;padding:7px calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px));border:none;border-inline:var(--dsh-sidebar-paint-inset,3px) solid transparent;border-radius:var(--dsw-radius-md);background:transparent;color:inherit;font:inherit;line-height:22px;text-align:left;white-space:nowrap;cursor:pointer}[data-cmc-nav-more]>span,[data-cmc-nav-customize-toggle]>span,[data-cmc-nav-panel-row]>span{display:inline-flex;align-items:center;justify-content:center;flex:none}@media(hover:hover){[data-cmc-nav-more]:hover,[data-cmc-nav-customize-toggle]:hover,[data-cmc-nav-panel-row]:hover{background-color:var(--dsw-alias-interactive-bg-hover)}}[data-cmc-nav-more]:focus-visible,[data-cmc-nav-customize-toggle]:focus-visible,[data-cmc-nav-panel-row]:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}[data-cmc-nav-more][aria-expanded="true"]{background-color:var(--dsw-alias-interactive-bg-hover)!important}[data-cmc-nav-more-popover]{padding:6px;margin:0;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.35));border-radius:12px;background:var(--dsw-alias-fill-l1,Canvas);color:var(--dsw-alias-label-primary);box-shadow:0 12px 40px rgba(0,0,0,.35);min-width:200px;max-width:min(288px,calc(100vw - 24px));max-height:max(160px,calc(100dvh - anchor(bottom) - 8px));overflow-y:auto}@supports(position-area:block-end){[data-cmc-nav-more-popover]{position-area:block-end span-inline-end;position-try-fallbacks:flip-inline;inset:auto}}@supports not (position-area:block-end){[data-cmc-nav-more-popover]{position:fixed;inset:auto auto 16px 16px}}@media(prefers-reduced-motion:no-preference){[data-cmc-nav-more-popover]{opacity:0;translate:0 -4px;transition:opacity .1s ease-in-out,translate .1s ease-in-out;transition-behavior:allow-discrete}[data-cmc-nav-more-popover]:popover-open{opacity:1;translate:0 0}@starting-style{[data-cmc-nav-more-popover]:popover-open{opacity:0;translate:0 -4px}}}[data-cmc-nav-separator]{height:1px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.35));margin:6px 4px}[data-cmc-nav-customize]{display:flex;flex-direction:column;gap:2px;padding:2px 4px 4px}[data-cmc-nav-customize-row]{display:flex;align-items:center;gap:8px;min-height:32px;padding:4px 8px;border-radius:var(--dsw-radius-md);cursor:pointer;line-height:22px}@media(hover:hover){[data-cmc-nav-customize-row]:hover{background-color:var(--dsw-alias-interactive-bg-hover)}}[data-cmc-nav-customize-row] input{width:16px;height:16px;flex:none;margin:0;accent-color:var(--dsw-alias-state-business-primary,#9f2636);cursor:pointer}[data-cmc-nav-rail]{align-items:center}[data-cmc-nav-rail]>[data-cmc-nav-row]{width:36px;height:36px;min-height:36px;justify-content:center;border-inline:0}[data-cmc-nav-rail]>[data-cmc-nav-row] [data-cmc-nav-icon]{left:50%;transform:translate(-50%,-50%)}[data-cmc-nav-rail]>[data-cmc-nav-row]>[data-slot] button{padding:0!important;justify-content:center!important;font-size:0!important;line-height:0!important;overflow:hidden!important}[data-cmc-nav-rail]>[data-cmc-nav-more]{width:36px;height:36px;min-height:36px;padding:0;justify-content:center;border-inline:0}[data-window-drag]>:is(button,span)>span{gap:6px!important}[data-window-drag]>:is(button,span)>span>span:first-child :is(svg,img){width:20px!important;height:20px!important}[data-window-drag]>:is(button,span)>span>span:last-child{font-size:15px!important;font-weight:500!important;letter-spacing:0!important;line-height:20px!important;height:20px!important}[data-window-drag]>:is(button,span)>span>span:last-child>span{font-size:15px!important;font-weight:500!important}[data-sidebar-toggle]>span:first-child :is(svg,img){width:20px!important;height:20px!important}[data-cmc-nav-customize-toggle][aria-expanded="true"]{background-color:var(--dsw-alias-interactive-bg-hover)!important}[data-cmc-nav-customize-popover]:not(:popover-open){display:none}[data-cmc-nav-customize-popover]{padding:6px;margin:0;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.35));border-radius:12px;background:var(--dsw-alias-fill-l1,Canvas);color:var(--dsw-alias-label-primary);box-shadow:0 12px 40px rgba(0,0,0,.35);min-width:200px;max-width:min(260px,calc(100vw - 16px));max-height:calc(100dvh - 32px);overflow-y:auto}@supports(position-area:right){[data-cmc-nav-customize-popover]{position-area:right;align-self:anchor-center;margin-inline:12px;position-try-fallbacks:flip-inline;inset:auto}}@supports not (position-area:right){[data-cmc-nav-customize-popover]{position:fixed;inset:auto 16px 16px auto}}`}</style>
            <nav data-cmc-nav data-cmc-nav-rail={wide ? undefined : true} aria-label="侧栏快捷入口">
              {CMC_NAV_ENTRIES.filter(entry => cmcNavVisible.includes(entry.id)).map(entry => renderCmcNavRow(entry))}
              <Tooltip label="更多工具" delayMs={500} disabled={wide}>
                <button
                  type="button"
                  data-cmc-nav-more
                  aria-label="更多工具"
                  aria-expanded={cmcNavMoreOpen}
                  aria-controls={cmcNavMoreId}
                  style={{ anchorName: cmcNavAnchorName } as unknown as CSSProperties}
                  onClick={toggleCmcNavMore}
                >
                  <span aria-hidden="true"><IconEllipsisOutlineRegular size={wide ? 16 : 18} /></span>
                  {wide && <span>更多工具</span>}
                </button>
              </Tooltip>
              <div
                key={cmcNavMoreId}
                ref={(el) => {
                  cmcNavMoreRef.current = el
                  if (!el || el.dataset.cmcNavInit === '1') return
                  el.dataset.cmcNavInit = '1'
                  el.setAttribute('popover', 'auto')
                  el.addEventListener('toggle', () => {
                    const open = el.matches(':popover-open')
                    setCmcNavMoreOpen(open)
                    if (!open) { setCmcNavCustomizeOpen(false); closeCmcNavCustomize(false) }
                  })
                }}
                data-cmc-nav-more-popover
                id={cmcNavMoreId}
                aria-label="更多工具"
                style={{ positionAnchor: cmcNavAnchorName } as unknown as CSSProperties}
                onClickCapture={(event) => {
                  const target = event.target as Element
                  if (target.closest('[data-cmc-nav-customize-toggle], [data-cmc-nav-customize]') !== null) return
                  if (target.closest('button') !== null) closeCmcNavMore()
                }}
              >
                {panels.filter(({ id }) => id === FIXED_PANEL_ID ? !cmcFixedPanelVisible : !cmcNativeMoreVisible && unpinned.includes(id)).map(({ id, label }) => (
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
                {CMC_NAV_ENTRIES.filter(entry => !cmcNavVisible.includes(entry.id)).map(entry => renderCmcNavRow(entry, 'more-'))}
                <div data-cmc-nav-separator aria-hidden="true" />
                <button
                  type="button"
                  ref={cmcNavCustomizeToggleRef}
                  data-cmc-nav-customize-toggle
                  aria-expanded={cmcNavCustomizeOpen}
                  aria-controls={cmcNavCustomizeId}
                  style={{ anchorName: cmcNavCustomizeAnchorName } as unknown as CSSProperties}
                  onClick={toggleCmcNavCustomize}
                >
                  <span aria-hidden="true"><IconSlidersTwoOutlineRegular size={16} /></span>
                  自定义侧边栏
                </button>
                <div
                  key={cmcNavCustomizeId}
                  ref={(el) => {
                    cmcNavCustomizeRef.current = el
                    if (!el || el.dataset.cmcNavCustomizeInit === '1') return
                    el.dataset.cmcNavCustomizeInit = '1'
                    el.setAttribute('popover', 'auto')
                    el.addEventListener('toggle', () => {
                      const open = el.matches(':popover-open')
                      setCmcNavCustomizeOpen(open)
                      if (!open && el.contains(document.activeElement)) {
                        const toggle = cmcNavCustomizeToggleRef.current
                        if (toggle !== null) focusWithoutRing(toggle, { preventScroll: true })
                      }
                    })
                  }}
                  data-cmc-nav-customize
                  data-cmc-nav-customize-popover
                  id={cmcNavCustomizeId}
                  aria-label="自定义侧边栏"
                  style={{ positionAnchor: cmcNavCustomizeAnchorName } as unknown as CSSProperties}
                >
                    {CMC_NAV_ENTRIES.map(entry => (
                      <label key={entry.id} data-cmc-nav-customize-row>
                        <input
                          type="checkbox"
                          checked={cmcNavVisible.includes(entry.id)}
                          onChange={(event) => { setCmcNavEntryVisible(entry.id, event.currentTarget.checked) }}
                        />
                        {entry.label}
                      </label>
                    ))}
                    <div data-cmc-nav-separator aria-hidden="true" />
                    {panels.map(({ id, label }) => (
                      <label key={id} data-cmc-nav-customize-row>
                        <input
                          type="checkbox"
                          checked={id === FIXED_PANEL_ID ? cmcFixedPanelVisible : !unpinned.includes(id)}
                          onChange={(event) => {
                            if (id === FIXED_PANEL_ID) setCmcFixedPanelVisibility(event.currentTarget.checked)
                            else setPinned(id, event.currentTarget.checked)
                          }}
                        />
                        {label}
                      </label>
                    ))}
                    <label data-cmc-nav-customize-row>
                      <input
                        type="checkbox"
                        checked={cmcNativeMoreVisible}
                        onChange={(event) => { setCmcNativeMoreVisibility(event.currentTarget.checked) }}
                      />
                      {t('panels.more')}
                    </label>
                </div>
              </div>
            </nav>
          </>
          <div className={css.regionArea}>
            {renderSlot('sidebar.workspaces', {
              wide,
              expandSidebar: () => { if (collapsed) toggleSidebar() },
            }, { hookContext: sectionHookContext })}
          </div>
        </div>
        <span className={css.scrollFade} aria-hidden="true" />
      </div>

      {copiedToast !== null && (
        <Toast key={copiedToast} tone="success" text={t('version.copied')} onDone={() => { setCopiedToast(null) }} />
      )}

      {/* The foot holds only the OEM Settings control; CMC plugins live in the shortcut nav above the workspaces. */}
      <div className={css.footArea}>
        <div className={css.settingsArea}>
          {renderSlot('sidebar.settings', { wide })}
        </div>
      </div>
    </div>
  )
}
