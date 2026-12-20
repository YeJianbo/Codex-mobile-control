/**
 * CMC shortcut nav patch for the locked DSH sidebar bundle
 * (@deepseek-ai/dsh-client-ui-sidebar, source-lock 0.3.0-rc.1, minified).
 *
 * The nav itself — styles, fixed/hidden/more state, popovers, and menu
 * persistence — lives in the readable TSX module
 * plugins-src/@cmc/navigation/src/SidebarNav.tsx. This patch only anchors
 * the locked bundle and wires it up:
 * - bundles that module with esbuild (CJS) and injects it as an IIFE in
 *   the sidebar factory, before SidebarRoot, so it executes once as part
 *   of the existing module — no separate plugin owner, no globals;
 *   react / react-dom / react/jsx-runtime stay external and resolve
 *   through the factory's require, and the primitives icons/Tooltip are
 *   handed to the component as props by the shell;
 * - calls the module's hook in SidebarRoot (which carries the visibility
 *   gates the native panel list reads) and renders its component above
 *   the workspaces;
 * - moves the footer.action render out of the foot (settings only there).
 *
 * Only the locked rc1 shape is anchored; there is no upgrade matrix for
 * previously patched bundles — a fresh prepare starts from the pristine
 * package. Re-running on an already patched bundle is a no-op.
 */
import { buildSync } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SIDEBAR_MODULE = '@deepseek-ai/dsh-client-ui-sidebar'

const here = path.dirname(fileURLToPath(import.meta.url))
const NAV_SOURCE = path.join(here, '..', 'plugins-src', '@cmc', 'navigation', 'src', 'SidebarNav.tsx')

// Marker of the injected module binding (factory scope, not a global).
const NAV_MODULE_NAME = 'cmcSidebarNavModule'
const NAV_MODULE_MARKER = `const ${NAV_MODULE_NAME} =`

// Locked rc1 anchors (minified bundle shapes) and their replacements.
const SIDEBAR_ROOT_FROM = 'function SidebarRoot({'
const STATE_FROM = 'const[copiedToast,setCopiedToast]=(0,react.useState)(null);'
const STATE_TO = STATE_FROM + '\nconst cmcNav=cmcSidebarNavModule.useCmcSidebarNav({unpinned,setPinned});'
const REGION_FROM = '(0,react_jsx_runtime.jsx)(`div`,{className:SidebarRoot_module_css_default.regionArea,'
const REGION_TO = '(0,react_jsx_runtime.jsx)(cmcSidebarNavModule.CmcSidebarNav,{wide,nav:cmcNav,panels,unpinned,activePanelId,openPanel,moreLabel:t(`panels.more`),renderSlot,renderFactorySlot,icons:_deepseek_ai_dsh_client_ui_primitives_client}),' + REGION_FROM
const FOOT_FROM = '(0,react_jsx_runtime.jsxs)(`div`,{className:SidebarRoot_module_css_default.footArea,children:[(0,react_jsx_runtime.jsx)(`div`,{className:SidebarRoot_module_css_default.footerActions,children:renderSlot(`sidebar.footer.action`,{wide})}),(0,react_jsx_runtime.jsx)(`div`,{className:SidebarRoot_module_css_default.settingsArea,children:renderSlot(`sidebar.settings`,{wide})})]})'
const FOOT_TO = '(0,react_jsx_runtime.jsxs)(`div`,{className:SidebarRoot_module_css_default.footArea,children:[(0,react_jsx_runtime.jsx)(`div`,{className:SidebarRoot_module_css_default.settingsArea,children:renderSlot(`sidebar.settings`,{wide})})]})'
const PANELS_NAV_GATE_FROM = 'panels.length>0&&(0,react_jsx_runtime.jsxs)(`nav`,{'
const PANELS_NAV_GATE_TO = 'panels.length>0&&(panels.some(({id})=>id===`plugins`?cmcNav.fixedPanelVisible:!unpinned.includes(id))||(hasEntryActions&&cmcNav.nativeMoreVisible))&&(0,react_jsx_runtime.jsxs)(`nav`,{'
const PANELS_FILTER_FROM = 'panels.filter(({id})=>id===`plugins`||!hasEntryActions||!unpinned.includes(id))'
const PANELS_FILTER_TO = 'panels.filter(({id})=>id===`plugins`?cmcNav.fixedPanelVisible:!unpinned.includes(id))'
const PANEL_MORE_GATE_FROM = 'hasEntryActions&&(0,react_jsx_runtime.jsx)(PanelMoreMenu,{'
const PANEL_MORE_GATE_TO = 'hasEntryActions&&cmcNav.nativeMoreVisible&&(0,react_jsx_runtime.jsx)(PanelMoreMenu,{'
const CAN_UNPIN_FROM = 'canUnpin:hasEntryActions&&id!==`plugins`'
const CAN_UNPIN_TO = 'canUnpin:hasEntryActions&&cmcNav.nativeMoreVisible&&id!==`plugins`'
const PANEL_MORE_ENTRIES_FROM = 'entries:panels.filter(({id})=>id!==`plugins`).map(({id,label})=>({id,label,pinned:!unpinned.includes(id),active:id===activePanelId})),onOpen:openPanel,onPinnedChange:setPinned'
const PANEL_MORE_ENTRIES_TO = 'entries:panels.map(({id,label})=>({id,label,pinned:id===`plugins`?cmcNav.fixedPanelVisible:!unpinned.includes(id),active:id===activePanelId})),onOpen:openPanel,onPinnedChange:(id,pinned)=>{if(id===`plugins`)cmcNav.setFixedPanelVisible(pinned);else setPinned(id,pinned);}'

const ANCHORS = [
  [SIDEBAR_ROOT_FROM, null, 'injected nav module before SidebarRoot'],
  [STATE_FROM, STATE_TO, 'shortcut-nav state hook'],
  [REGION_FROM, REGION_TO, 'shortcut nav above workspaces'],
  [FOOT_FROM, FOOT_TO, 'footer keeps settings only'],
  [PANELS_NAV_GATE_FROM, PANELS_NAV_GATE_TO, 'empty native panel list unmounts'],
  [PANELS_FILTER_FROM, PANELS_FILTER_TO, 'fixed plugins panel visibility filter'],
  [PANEL_MORE_GATE_FROM, PANEL_MORE_GATE_TO, 'native more visibility gate'],
  [CAN_UNPIN_FROM, CAN_UNPIN_TO, 'unpin button only while native More renders'],
  [PANEL_MORE_ENTRIES_FROM, PANEL_MORE_ENTRIES_TO, 'native more includes hidden fixed panel'],
]

function replaceOnce(source, from, to, label) {
  const at = source.indexOf(from)
  if (at < 0) throw new Error(`DSH manage-group patch: anchor missing for ${label}`)
  if (source.indexOf(from, at + from.length) >= 0) throw new Error(`DSH manage-group patch: anchor not unique for ${label}`)
  return source.slice(0, at) + to + source.slice(at + from.length)
}

/**
 * Bundle the TSX nav module and wrap it as a factory-scope IIFE binding.
 * The CJS output's free `require` resolves to the factory's require for
 * the external react/react/jsx-runtime imports; its `module`/`exports`
 * are the IIFE-local pair declared here, shadowing the factory's own.
 */
export function buildSidebarNavModuleCode() {
  const result = buildSync({
    entryPoints: [NAV_SOURCE],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    charset: 'utf8',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const body = result.outputFiles[0].text
  return [
    '/* @cmc/navigation SidebarNav.tsx (built by patches/manage-group.mjs; do not edit this injected copy) */',
    `const ${NAV_MODULE_NAME} = (() => {`,
    'const module = { exports: {} };',
    'const exports = module.exports;',
    body,
    'return module.exports;',
    '})();',
    '',
  ].join('\n')
}

/**
 * Patch one copied DSH client bundle in place.
 *
 * @param module - scanPackages module record (`{ id, ... }`) or the module id string.
 * @param file - path of the copied `client.js` to rewrite.
 * @returns true when the file was changed, false when already patched or not the sidebar module.
 */
export function applyManageGroupPatch(module, file) {
  const id = typeof module === 'string' ? module : module?.id ?? module?.name ?? ''
  if (id !== SIDEBAR_MODULE) return false
  const source = fs.readFileSync(file, 'utf8')
  if (source.includes(NAV_MODULE_MARKER)) {
    if (!source.includes('useCmcSidebarNav') || !source.includes('data-cmc-nav-more-popover')) {
      throw new Error('DSH manage-group patch: partial shortcut-nav module already present')
    }
    return false
  }
  let next = source
  const moduleCode = buildSidebarNavModuleCode()
  for (const [from, to, label] of ANCHORS) {
    next = replaceOnce(next, from, to ?? moduleCode + from, label)
  }
  fs.writeFileSync(file, next)
  return true
}

export default applyManageGroupPatch
