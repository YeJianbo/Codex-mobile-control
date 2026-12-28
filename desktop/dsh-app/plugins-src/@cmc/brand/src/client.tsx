// The two sidebar slots share the selected harness. The transport commits
// a switch before the menu restores that harness's last session.
import { hostBus } from '../../../../host-bus'
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { BrandWordmark, FishLogo } from '@deepseek-ai/dsh-client-ui-primitives/client'

type HarnessIconDef = { viewBox: string; paths: { d: string; fr: boolean }[] }

/** 宿主 sidebar.brand.mark 渲染时传入的 mark 呈现（renderSlot {size:24}）。 */
interface BrandMarkProps { size: number }

const HARNESS_ICONS: Record<string, HarnessIconDef> = {
  "codex": {
    viewBox: "0 0 24 24",
    paths: [
      {
        d: "M16.0005 13.5992C16.4972 13.5995 16.9007 14.0029 16.9009 14.4996C16.9009 14.9965 16.4974 15.3997 16.0005 15.4H13.0005C12.5035 15.4 12.1002 14.9967 12.1002 14.4996C12.1004 14.0027 12.5036 13.5992 13.0005 13.5992H16.0005Z",
        fr: false
      },
      {
        d: "M8.03765 8.72811C8.46377 8.47284 9.01638 8.61074 9.27203 9.03671L10.6177 11.2789C10.8836 11.7221 10.8834 12.277 10.6177 12.7203L9.27203 14.9625C9.01633 15.3887 8.46385 15.5267 8.03765 15.2711C7.61143 15.0153 7.47333 14.4629 7.72906 14.0367L8.95074 11.9996L7.72906 9.96249C7.47341 9.53628 7.61146 8.98382 8.03765 8.72811Z",
        fr: false
      },
      {
        d: "M9.3316 2.03768C11.1644 1.54688 13.0268 2.04668 14.356 3.20174C16.0859 2.86512 17.9511 3.36418 19.2935 4.70663C20.6356 6.04882 21.1326 7.91288 20.7964 9.64217C21.9527 10.9716 22.4534 12.8349 21.9625 14.6685C21.4711 16.5025 20.1051 17.8657 18.439 18.439C17.8658 20.1047 16.503 21.47 14.6695 21.9615C12.8356 22.4528 10.9727 21.9519 9.64312 20.7955C7.91371 21.1319 6.04993 20.635 4.70757 19.2926C3.36558 17.9505 2.86659 16.0866 3.20269 14.357C2.04693 13.0273 1.54757 11.1638 2.03863 9.33065C2.52997 7.49759 3.89436 6.13282 5.56011 5.55917C6.13382 3.8935 7.49837 2.52891 9.3316 2.03768ZM13.2623 4.63534C12.3606 3.80149 11.067 3.4361 9.79742 3.77596C8.52745 4.11626 7.58924 5.0796 7.22515 6.25253C7.08145 6.71575 6.71753 7.07928 6.25445 7.22323C5.08133 7.58702 4.11844 8.52622 3.77789 9.79647C3.43759 11.0667 3.80148 12.3606 4.63531 13.2623C4.96467 13.6184 5.09776 14.1154 4.99078 14.5885C4.71939 15.7864 5.05109 17.0891 5.98101 18.0191C6.91085 18.949 8.21345 19.2801 9.41168 19.0084L9.58941 18.9791C9.94695 18.9432 10.3065 19.0397 10.5982 19.2496L10.7378 19.3639L10.9117 19.5142C11.8015 20.2407 13.0127 20.5413 14.2037 20.2223C15.4733 19.8818 16.4111 18.9191 16.775 17.7457C16.9189 17.2824 17.2832 16.9186 17.7466 16.775L17.9634 16.6998C19.0376 16.2923 19.9051 15.3936 20.2242 14.2027C20.5641 12.9328 20.1989 11.6385 19.3648 10.7369C19.0353 10.3806 18.9021 9.88399 19.0093 9.41073L19.0533 9.18514C19.2372 8.0514 18.8917 6.85176 18.0201 5.98006C17.0901 5.05003 15.7865 4.71826 14.5884 4.98983C14.1153 5.09712 13.6186 4.96467 13.2623 4.63534Z",
        fr: true
      }
    ]
  },
  "pi": {
    viewBox: "0 0 560 560",
    paths: [
      {
        d: "M420 280H280V140H0V0H420V280Z",
        fr: false
      },
      {
        d: "M560 560H420V280H560V560Z",
        fr: false
      },
      {
        d: "M140 560H0V140H140V280H280V420H140V560Z",
        fr: false
      }
    ]
  },
  "claude": {
    viewBox: "0 0 24 24",
    paths: [
      {
        d: "M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z",
        fr: true
      }
    ]
  },
  "antigravity": {
    viewBox: "0 0 24 24",
    paths: [
      {
        d: "M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z",
        fr: true
      }
    ]
  },
  "grok": {
    viewBox: "0 0 24 24",
    paths: [
      {
        d: "M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815",
        fr: true
      }
    ]
  },
  "opencode": {
    viewBox: "0 0 24 24",
    paths: [
      {
        d: "M16 6H8v12h8V6zm4 16H4V2h16v20z",
        fr: true
      }
    ]
  },
  "deepseek": {
    viewBox: "0 0 60 60",
    paths: [
      {
        d: "M55.6128 3.47119C55.0175 3.17944 54.7611 3.73535 54.413 4.01782C54.2939 4.10889 54.1932 4.22729 54.0924 4.33667C53.2223 5.26587 52.2057 5.87646 50.8776 5.80347C48.9359 5.69409 47.2781 6.30469 45.8126 7.78979C45.5012 5.9585 44.4663 4.86499 42.8909 4.16357C42.0667 3.79907 41.2332 3.43457 40.6561 2.64185C40.2532 2.07715 40.1432 1.44849 39.9418 0.828857C39.8135 0.455322 39.6853 0.0725098 39.2548 0.00878906C38.7877 -0.0639648 38.6045 0.327637 38.4213 0.655762C37.6886 1.99512 37.4047 3.47119 37.4321 4.96533C37.4962 8.32739 38.9159 11.0059 41.7369 12.9102C42.0575 13.1289 42.1399 13.3474 42.0392 13.6665C41.8468 14.3225 41.6178 14.9602 41.4164 15.6162C41.2881 16.0354 41.0957 16.1265 40.647 15.9441C39.0991 15.2974 37.7618 14.3406 36.5803 13.1836C34.5745 11.2429 32.761 9.10181 30.4988 7.42529C29.9675 7.03345 29.4363 6.66919 28.8867 6.32275C26.5786 4.08154 29.189 2.24097 29.7935 2.02246C30.4254 1.79468 30.0133 1.01099 27.9708 1.02026C25.9283 1.0293 24.0599 1.71265 21.6786 2.62378C21.3306 2.7605 20.9641 2.8606 20.5886 2.94263C18.4271 2.53271 16.1831 2.44141 13.8384 2.70581C9.42371 3.19775 5.89758 5.28418 3.30554 8.84668C0.191406 13.1289 -0.54126 17.9941 0.356323 23.0691C1.29968 28.4172 4.02905 32.8452 8.22388 36.3076C12.5745 39.8972 17.5845 41.6558 23.2997 41.3186C26.771 41.1182 30.6361 40.6536 34.9958 36.9636C36.0948 37.5103 37.2489 37.7288 39.1632 37.8928C40.6378 38.0295 42.0575 37.8201 43.1565 37.5923C44.8784 37.2278 44.7594 35.6333 44.1366 35.3418C39.09 32.9912 40.1981 33.9478 39.1907 33.1733C41.7552 30.1394 45.6204 26.9868 47.1316 16.7732C47.2506 15.9624 47.1499 15.4521 47.1316 14.7961C47.1224 14.3953 47.214 14.2405 47.672 14.1948C48.9359 14.0491 50.1632 13.7029 51.2898 13.0833C54.5596 11.2976 55.8784 8.36377 56.1898 4.84692C56.2357 4.30933 56.1807 3.75342 55.6128 3.47119ZM27.119 35.123C22.2281 31.2783 19.856 30.0117 18.8759 30.0664C17.96 30.1211 18.1249 31.1689 18.3263 31.8523C18.537 32.5264 18.8118 32.9912 19.1964 33.5833C19.462 33.9751 19.6453 34.5581 18.9309 34.9956C17.3555 35.9705 14.6169 34.6675 14.4886 34.6038C11.3014 32.7268 8.63611 30.2485 6.75842 26.8594C4.94495 23.5974 3.89172 20.0989 3.71765 16.3633C3.67188 15.4614 3.9375 15.1423 4.83508 14.9785C6.0166 14.7598 7.23474 14.7141 8.41626 14.8872C13.408 15.6162 17.6577 17.8484 21.2206 21.3835C23.2539 23.397 24.7926 25.8025 26.3772 28.1531C28.0624 30.6494 29.8759 33.0276 32.184 34.9773C32.9991 35.6606 33.6494 36.1799 34.2722 36.5627C32.3947 36.7722 29.2622 36.8179 27.119 35.123ZM29.4637 20.0442C29.4637 19.6433 29.7843 19.3245 30.1874 19.3245C30.2789 19.3245 30.3613 19.3425 30.4346 19.3699C30.5354 19.4065 30.627 19.4612 30.7002 19.543C30.8285 19.6707 30.9017 19.8528 30.9017 20.0442C30.9017 20.4451 30.5812 20.7639 30.1782 20.7639C29.7751 20.7639 29.4637 20.4451 29.4637 20.0442ZM36.7452 23.7798C36.2781 23.9712 35.811 24.135 35.3622 24.1533C34.6661 24.1897 33.9059 23.9072 33.4938 23.561C32.8527 23.0234 32.3947 22.7229 32.2023 21.7844C32.1199 21.3835 32.1656 20.7639 32.239 20.4087C32.4038 19.6433 32.2206 19.1514 31.6803 18.7048C31.2406 18.3403 30.6819 18.2402 30.0682 18.2402C29.8392 18.2402 29.6287 18.1399 29.4729 18.0579C29.2164 17.9304 29.0059 17.6116 29.2073 17.2197C29.2714 17.0923 29.5829 16.7825 29.6561 16.7278C30.4896 16.2539 31.4513 16.4089 32.3397 16.7642C33.1641 17.1013 33.7869 17.7209 34.6844 18.5955C35.6003 19.6523 35.7651 19.9441 36.2872 20.7366C36.6995 21.3562 37.075 21.9939 37.3314 22.7229C37.4871 23.1785 37.2856 23.552 36.7452 23.7798Z",
        fr: false
      }
    ]
  },
  "zcode": {
    viewBox: "0 0 24 24",
    paths: [
      {
        d: "M0,0h24v24H0zM5,5h14v2.5L8.5,16.5H19V19H5v-2.5L15.5,7.5H5z",
        fr: true
      }
    ]
  }
}

const resolveHarnessIcon = (id: string): HarnessIconDef | undefined => {
  const key = (id || '').toLowerCase()
  return HARNESS_ICONS[key]
    || (key.indexOf('claude') === 0 ? HARNESS_ICONS.claude : undefined)
    || (key === 'agy' || key.indexOf('antigravity') === 0 ? HARNESS_ICONS.antigravity : undefined)
}

function HarnessGlyph({ id, size }: { id: string; size: number }) {
  const icon = resolveHarnessIcon(id)
  if (!icon) return <FishLogo size={size} />
  return (
    <svg width={size} height={size} viewBox={icon.viewBox} aria-hidden="true" style={{ display: 'block', flex: 'none' }}>
      {icon.paths.map((p, i) => <path key={i} d={p.d} fill="currentColor" fillRule={p.fr ? 'evenodd' : undefined} />)}
    </svg>
  )
}

const CMC_BRAND_STYLE_ID = 'cmc-brand-switcher-style'
const CMC_BRAND_CSS = `[data-harness-switcher],[data-harness-switcher] *{-webkit-user-select:none;user-select:none}
button,nav,select,summary,input[type="button"],input[type="checkbox"],input[type="radio"],input[type="submit"],input[type="reset"],[role="menu"],[role="menuitem"],[role="menuitemradio"],[role="tablist"],[role="tab"],[data-composer-stat]{-webkit-user-select:none;user-select:none}
input,textarea,[contenteditable="true"],pre,code,[data-chat-flow]{-webkit-user-select:text;user-select:text}
div[data-window-drag]:has([data-harness-switcher]){height:52px;padding-top:4px}
html[data-windows-titlebar] div[data-window-drag]:has([data-harness-switcher]){height:36px}
div[data-window-drag]:has([data-harness-switcher-trigger])>:first-child{border-radius:8px;transition:box-shadow .12s ease-out,background-color .12s ease-out}
@media (hover:hover){div[data-window-drag]:has([data-harness-switcher-trigger])>:first-child:hover{background:rgba(127,127,127,.10);box-shadow:0 1px 5px rgba(0,0,0,.10)}}
[data-harness-switcher-trigger]{border-radius:6px;transition:opacity .12s ease-out,box-shadow .12s ease-out,background-color .12s ease-out}
[data-harness-switcher-trigger]:focus-visible{outline:2px solid rgba(96,165,250,.85);outline-offset:1px}
[data-harness-switcher-menu]{animation:cmc-harness-menu-in .14s ease-out}
@keyframes cmc-harness-menu-in{from{opacity:0;transform:translateY(-3px) scale(.985)}to{opacity:1;transform:none}}
[data-harness-switcher-item]{transition:background-color .12s ease-out,opacity .12s ease-out,transform .12s ease-out}
@media (hover:hover){[data-harness-switcher-item]:not(:disabled):hover{background:rgba(127,127,127,.12)!important;transform:translateX(1px)}}
[data-harness-switcher-item]:focus-visible{outline:2px solid rgba(96,165,250,.85);outline-offset:-2px}
@media (prefers-reduced-motion:reduce){[data-harness-switcher-menu]{animation:none}[data-harness-switcher-trigger],[data-harness-switcher-item]{transition:none}[data-harness-switcher-item]:hover{transform:none}}`

const ensureCmcBrandStyles = (): void => {
  if (typeof document === 'undefined') return
  if (document.getElementById(CMC_BRAND_STYLE_ID) !== null) return
  const tag = document.createElement('style')
  tag.id = CMC_BRAND_STYLE_ID
  tag.textContent = CMC_BRAND_CSS
  document.head.appendChild(tag)
}

/**
 * Render the harness-aware mark with the presentation requested by its host surface.
 * @param props - Host-supplied mark presentation ({size}).
 * @returns the current harness glyph, falling back to the fish logo.
 */
export function OfficialBrandMark({ size }: BrandMarkProps) {
  const [currentId, setCurrentId] = useState<string | undefined>(() => readCatalog()?.current ?? (localStorage.getItem('cmc.dsh.harness') || undefined))
  useEffect(() => {
    const sync = () => setCurrentId(readCatalog()?.current ?? (localStorage.getItem('cmc.dsh.harness') || undefined))
    const onHarness = (e: Event) => {
      const detail = (e as CustomEvent<{ current?: string; harness?: string }>).detail
      const id = detail?.current || detail?.harness
      if (id) setCurrentId(id)
      else sync()
    }
    const onStorage = (e: StorageEvent) => { if (e.key === CATALOG_KEY || e.key === 'cmc.dsh.harness' || e.key === null) sync() }
    window.addEventListener('cmc:harness', onHarness as EventListener)
    window.addEventListener('cmc:harness-change', onHarness as EventListener)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener('cmc:harness', onHarness as EventListener)
      window.removeEventListener('cmc:harness-change', onHarness as EventListener)
      window.removeEventListener('storage', onStorage)
    }
  }, [])

  useEffect(() => { ensureCmcBrandStyles() }, [])
  return <HarnessGlyph id={currentId || ''} size={size} />
}

interface HarnessItem {
  id: string
  label: string
  available: boolean
}

interface HarnessCatalog {
  current?: string
  items: HarnessItem[]
}

const CATALOG_KEY = 'cmc.dsh.harness.catalog'

const readCatalog = (): HarnessCatalog | undefined => {
  try {
    const raw = localStorage.getItem(CATALOG_KEY)
    return raw ? JSON.parse(raw) as HarnessCatalog : undefined
  } catch { return undefined }
}

const readMemory = (): Record<string, { sessionId?: string; workspaceId?: string }> => {
  try {
    return JSON.parse(localStorage.getItem('cmc.dsh.harness.memory') || '{}') as Record<string, { sessionId?: string; workspaceId?: string }>
  } catch { return {} }
}

/**
 * Navigate after a harness switch completes: reopen the remembered session
 * through the shell `cmc:open-session` bridge (native workspace navigation,
 * works even when the workspace tree is collapsed), or open that harness's
 * blank new session through the shell new-session action, without sending
 * anything.
 */
const navigateToHarnessSession = async (harnessId: string): Promise<void> => {
  const memory = readMemory()[harnessId] || {}
  // A newer switch supersedes this restore: never dispatch or click into
  // a scope that is no longer current.
  const stillCurrent = () => readCatalog()?.current === harnessId
  if (memory.sessionId) {
    if (!stillCurrent()) return
    if (!hostBus().emit('cmc:open-session', { sessionId: memory.sessionId })) {
      // Shell bridge absent (preview builds): expand the remembered
      // workspace once, then click its session row when it renders.
      const started = Date.now()
      let expanded = false
      const timer = setInterval(() => {
        if (!stillCurrent()) { clearInterval(timer); return }
        const row = document.querySelector(`[data-row-key="session:${memory.sessionId}"]`) as HTMLElement | null
        if (row !== null) { clearInterval(timer); row.click(); return }
        if (!expanded && memory.workspaceId) {
          expanded = true
          const headers = [...document.querySelectorAll('[data-row-key^="workspace:"]')] as HTMLElement[]
          const header = headers.find(el => { const k = el.getAttribute('data-row-key') || ''; return k === `workspace:${memory.workspaceId}` || k.endsWith(String(memory.workspaceId)) })
            || headers.find(el => (el.textContent || '').includes('proj'))
          header?.click()
        }
        if (Date.now() - started > 3000) clearInterval(timer)
      }, 200)
    }
    return
  }
  // No remembered session: open this harness's blank new session through
  // the shell's own new-session button (located by its stable
  // aria-keyshortcuts attribute, never by visible text). The client-side
  // action creates/reuses the blank binding properly; nothing is sent.
  if (!stillCurrent()) return
  const newSessionButton = document.querySelector('button[aria-keyshortcuts]') as HTMLElement | null
  if (newSessionButton) { newSessionButton.click(); return }
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', ctrlKey: true, altKey: true, bubbles: true, cancelable: true }))
}

/**
 * Harness switcher occupying the brand-name slot: shows the current harness
 * and opens a menu to switch the isolation scope. Selection is handed to the
 * gateway transport through localStorage + a window event; the transport
 * owns server-side filtering, defaults and per-harness memory.
 * @returns the switcher, or the plain wordmark until the catalog arrives.
 */
export function OfficialBrandName() {
  const [catalog, setCatalog] = useState<HarnessCatalog | undefined>(readCatalog)
  const [open, setOpen] = useState(false)
  const [pendingNav, setPendingNav] = useState<string | undefined>(undefined)
  const rootRef = useRef<HTMLSpanElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  /*cmc-switcher-portal-v3*/
  useEffect(() => { ensureCmcBrandStyles() }, [])
  useEffect(() => {
    const sync = () => setCatalog(readCatalog())
    const onStorage = (e: StorageEvent) => { if (e.key === CATALOG_KEY || e.key === null) sync() }
    window.addEventListener('storage', onStorage)
    window.addEventListener('cmc:harness', sync as EventListener)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('cmc:harness', sync as EventListener)
    }
  }, [])
  useEffect(() => {
    if (pendingNav === undefined) return
    const onHarness = (e: Event) => {
      const {current, rejected} = (e as CustomEvent<{ current?: string; rejected?: string }>).detail ?? {}
      if (rejected === pendingNav) { setPendingNav(undefined); return }
      if (current !== pendingNav) return
      setPendingNav(undefined)
      void navigateToHarnessSession(pendingNav)
    }
    window.addEventListener('cmc:harness', onHarness as EventListener)
    return () => window.removeEventListener('cmc:harness', onHarness as EventListener)
  }, [pendingNav])
  useEffect(() => {
    if (!open) return
    const onPointer = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node) && !menuRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onPointer)
    return () => document.removeEventListener('pointerdown', onPointer)
  }, [open])
  // The sidebar ancestors clip absolutely-positioned menus
  // (overflow:hidden brand row/column), so the open menu renders
  // through a real react-dom portal on document.body and is fixed
  // under the trigger (flipped above when it would leave the viewport).
  useEffect(() => {
    if (!open) return
    const menu = menuRef.current
    const trigger = triggerRef.current
    if (!menu || !trigger) return
    const place = () => {
      const r = trigger.getBoundingClientRect()
      menu.style.position = 'fixed'
      menu.style.left = `${r.left}px`
      menu.style.maxHeight = `${Math.max(120, window.innerHeight - r.bottom - 16)}px`
      menu.style.overflowY = 'auto'
      menu.style.top = `${r.bottom + 6}px`
      const mh = menu.offsetHeight
      if (r.bottom + 6 + mh > window.innerHeight - 8) menu.style.top = `${Math.max(8, r.top - mh - 6)}px`
      menu.style.zIndex = '9999'
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open])
  const current = catalog?.items.find(item => item.id === catalog.current)
  if (catalog === undefined || current === undefined) return <BrandWordmark includeMark={false} />
  const select = (id: string) => {
    setOpen(false)
    triggerRef.current?.focus()
    if (id === catalog.current && pendingNav === undefined) return
    setPendingNav(id)
    window.dispatchEvent(new CustomEvent('cmc:harness-change', { detail: { harness: id } }))
  }
  const closeOnEscape = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); triggerRef.current?.focus() }
  }
  return (
    <span ref={rootRef} data-harness-switcher style={{ position: 'relative', display: 'inline-flex', userSelect: 'none' }}>
      <button
        ref={triggerRef}
        type="button"
        data-harness-switcher
        data-harness-switcher-trigger
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`当前助手：${current.label}，点击切换`}
        onClick={(e) => { e.stopPropagation(); setOpen(v => !v) }}
        onKeyDown={closeOnEscape}
        style={{ WebkitAppRegion: 'no-drag', display: 'inline-flex', alignItems: 'center', gap: 4, background: 'none', border: 'none', padding: 0, margin: 0, font: 'inherit', color: 'inherit', cursor: 'pointer', whiteSpace: 'nowrap', userSelect: 'none' } as CSSProperties}
      >
        <span style={{ whiteSpace: 'nowrap' }}>{current.label}</span>
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label="切换助手"
          data-harness-switcher-menu
          onKeyDown={closeOnEscape}
          style={{ width: 240, maxWidth: 'calc(100vw - 16px)', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: 4, padding: 6, borderRadius: 12, border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.28))', background: 'var(--dsw-alias-bg-layer-2, var(--bg-elevated, Canvas))', color: 'var(--dsw-alias-label-primary, CanvasText)', backdropFilter: 'blur(14px)', boxShadow: '0 10px 30px rgba(0,0,0,0.18)', userSelect: 'none' }}
        >
          {catalog.items.map(item => (
            <button
              key={item.id}
              type="button"
              role="menuitemradio"
              aria-checked={item.id === catalog.current}
              disabled={!item.available}
              data-harness-switcher
              data-harness-switcher-item
              data-harness-id={item.id}
              onClick={(e) => { e.stopPropagation(); select(item.id) }}
              style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', width: '100%', boxSizing: 'border-box', minHeight: 48, padding: '8px 12px', border: 'none', borderRadius: 6, background: item.id === catalog.current ? 'rgba(127,127,127,0.14)' : 'none', opacity: item.available ? 1 : 0.55, font: 'inherit', color: 'inherit', cursor: item.available ? 'pointer' : 'default', textAlign: 'left', userSelect: 'none' }}
            >
              <span aria-hidden="true" style={{ flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 22, height: 22 }}>
                <HarnessGlyph id={item.id} size={22} />
              </span>
              <span style={{ flex: '1 1 auto', minWidth: 0, marginLeft: 8, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
                <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.label}</span>
                {!item.available && <span style={{ fontSize: 10, lineHeight: '14px', opacity: 0.7, whiteSpace: 'nowrap' }}>不可用</span>}
              </span>
              <span aria-hidden="true" style={{ flex: 'none', marginLeft: 8, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 14, height: 14 }}>
                {item.id === catalog.current && (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M20 6 9 17l-5-5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
                )}
              </span>
            </button>
          ))}
        </div>, document.body)}
    </span>
  )
}

interface BrandPluginCtx {
  slots: {
    inject: (name: string, factory: () => unknown) => void;
    register: (options: Record<string, unknown>, component: unknown) => unknown;
  };
}

/**
 * 注册品牌位：与锁定版官方 brand owner 的 apply 同形——先 inject
 * mark 插槽存在、内层注入 name 插槽后以生成器 yield 依次 register
 * 两个单例插槽。不走官方 profile guard、不注册 hero 装饰。
 * @param ctx - 宿主插件上下文（slots 服务由 inject 声明注入）。
 */
function apply(ctx: BrandPluginCtx): void {
  ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.inject('sidebar.brand.name', function* () {
    yield ctx.slots.register({ name: 'sidebar.brand.mark' }, OfficialBrandMark);
    yield ctx.slots.register({ name: 'sidebar.brand.name' }, OfficialBrandName);
  }));
}

const inject = ['slots'];
export { apply, inject };
