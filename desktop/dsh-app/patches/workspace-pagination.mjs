/**
 * Outer pagination + sidebar sections for the grouped/tree sidebar browser
 * (WorkspaceBrowser.tsx SessionTree) in the DSH client-ui-workspace bundle.
 *
 * Target: the 0.3.0-rc.1 npm bundle (`lib/client.js`), which is minified onto
 * long lines (no spaces, backtick strings, the CSS module text lives in the
 * `meta.stylesheets` entry, primitives are imported as
 * `_deepseek_ai_dsh_client_ui_primitives_client`, and SessionNodeItem takes
 * `renderFactorySlot`/`useContextMenuOpener`). Anchors below are the exact
 * rc1 minified forms; the inserted code is written spaced/readable on its
 * own lines, which is valid inside the minified line. The same-package `src`
 * is the semantic reference.
 *
 * Final behaviour (the state the old pretty-bundle patch chain converged to,
 * reproduced directly):
 *
 *   const WORKSPACE_PAGE_SIZE = 5;
 *   // Server-provided root order is kept (no recency re-sort of projects).
 *   // The window reveals the root owning a search-revealed session by
 *   // replacing the last visible row, so opening a session never hides its
 *   // project behind the page cut. Projects load on button click only.
 *   const visibleRootGroups = recentRootGroups.slice(0, workspaceWindow);
 *   // Render visibleRootGroups; the load-more button is the last
 *   // AnimatedRows row (cmcWorkspaceOverflow, data-row-key
 *   // "workspaces-overflow") so it follows the last project at normal row
 *   // spacing and scrolls with the list.
 *
 * Inner pagination is upstream already and is left untouched:
 * SESSION_WATERMARK_BASE = 5 per expanded project, the native overflow
 * button adds SESSION_WATERMARK_BASE at a time (or reveals all when fewer
 * remain), watermarks are keyed by project and dropped on collapse, and
 * requiredWatermark still raises a project to cover its current/running/
 * pending/revealed sessions. Search (SearchResults/deriveSearchResults) and
 * the flat list are untouched, so global search still queries every
 * project/session through the existing host search path.
 *
 * Dynamic per-project loading (gateway-adapter side): expanding a project
 * dispatches `cmc:project-expand`, the native overflow button dispatches
 * `cmc:project-more` with the next prefix limit; the adapter fetches that
 * project's prefix page from the gateway (limit 5/10/15...) and reports
 * back `cmc:project-page` {path, limit, hasMore}. The reported hasMore
 * keeps the native overflow button alive even when every already-loaded
 * summary is visible, so a project with no sessions in the global prefix
 * still pages 5 -> 10 -> ... on click. Closed projects are never fetched.
 * Page state and the workspace window reset on `cmc:harness`.
 *
 * Sidebar sections (Android NativeScreen order: projects, running,
 * completed-unread, pinned, recent): SessionTree gains collapsible
 * cmc.section.* headings.
 * The projects heading folds the existing AnimatedRows page (5 roots,
 * 5-session watermarks and per-project adapter paging unchanged); the
 * shortcut sections are siblings outside AnimatedRows (its rowKeys must
 * stay unique) and reuse SessionNodeItem with the rc1 props
 * (renderFactorySlot/useContextMenuOpener are in SessionTree scope in rc1),
 * so right-click menu (pin), rename, hover card and guardedOpen behave
 * exactly as in project rows. Classification reuses the loaded summaries
 * only -- sessionVisible + sessionNode over list.byId (origin-subagent,
 * origin-side and blank rows excluded upstream/by the draft step below,
 * running = node.running || runningSubagentCount > 0, completed =
 * node.completed (completionUnread) excluding running nodes, pinned
 * from rowState.pinnedSessionIds, recent = non-pinned by
 * orderByRecency) --
 * and never fetches: recent reveals the already-loaded rows 10 at a
 * time and the window resets on cmc:harness with the rest of the store.
 * Section order (projects/active/completed/pinned/recent) is
 * user-reorderable (a stored pre-completed order gains completed
 * immediately after active; see SECTION_ORDER_READ_NEW):
 * headings are draggable (native DnD) and Alt+ArrowUp/Down on a focused
 * heading swaps neighbours, persisted per machine in localStorage
 * (cmc.dsh.sidebar-section-order, mirrored into the durable settings
 * doc by the transport mirror and re-read on cmc:settings-seeded when
 * seeding lands after mount, unless the user already reordered).
 * Only the shortcut wrappers carry a
 * signed flex order around the projects slots (order 0), so the DOM,
 * expanded state, in-section sorting and every pagination window are
 * untouched. treeBody/.list become one shared scroller
 * (cmc-workspace-section-scroll / cmc-workspace-section-projects).
 *
 * Blank (unsent draft) sessions are not sidebar rows: sessionVisible
 * drops every blank session in rc1 except the current one; the patch
 * drops the current exception too (structural flag, never title text, so
 * a real session titled 新会话 still shows). The draft stays open in the
 * editor; its row appears once the first prompt flips blank to false.
 * The gateway adapter's synthetic pending-create placeholders
 * (`gw-<uuid>` from crypto.randomUUID(), pendingCreates) are excluded by
 * the same function with an anchored exact-UUID match: the first prompt
 * flips a placeholder to blank=false before the real create resolves, and
 * only that exact shape is dropped, so real session ids stay visible in
 * groups/recent while the placeholder never renders a row.
 * Subagent isolation is upstream in rc1: sessionVisible already returns
 * false for origin subagent and side, and that clause is kept verbatim.
 *
 * Only root groups are sliced, so the rows that reach React/AnimatedRows --
 * and therefore the DOM -- are one page of projects (plus any page needed
 * to keep the revealed root in view). The slice is purely presentational
 * over the already-ordered root groups; no ordering is recomputed and no
 * session summaries are added to the sidebar store.
 */
import fs from 'node:fs'

const WORKSPACE_MODULE = '@deepseek-ai/dsh-client-ui-workspace'

const frag = (...parts) => parts.join('\n')

function replaceOnce(source, from, to, label) {
  const at = source.indexOf(from)
  if (at < 0) throw new Error(`DSH workspace pagination patch: anchor missing for ${label}`)
  if (source.indexOf(from, at + from.length) >= 0) throw new Error(`DSH workspace pagination patch: anchor not unique for ${label}`)
  return source.slice(0, at) + to + source.slice(at + from.length)
}

function replaceOnceWithin(source, startMarker, endMarker, from, to, label) {
  const start = source.indexOf(startMarker)
  const end = start < 0 ? -1 : source.indexOf(endMarker, start)
  if (start < 0 || end < 0) throw new Error(`DSH workspace pagination patch: scope missing for ${label}`)
  const scope = source.slice(start, end)
  const at = scope.indexOf(from)
  if (at < 0) throw new Error(`DSH workspace pagination patch: anchor missing for ${label}`)
  if (scope.indexOf(from, at + from.length) >= 0) throw new Error(`DSH workspace pagination patch: anchor not unique for ${label}`)
  return source.slice(0, start + at) + to + source.slice(start + at + from.length)
}

// --- Outer workspace window -------------------------------------------------
const PAGE_CONSTANT_FROM = 'const SESSION_WATERMARK_BASE=5;'
const PAGE_CONSTANT_TO = frag(
  'const SESSION_WATERMARK_BASE=5;',
  '/** Root Workspace rows rendered per outer page in the grouped/tree browser. */',
  'const WORKSPACE_PAGE_SIZE = 5;',
)

const ROOT_GROUPS_FROM = 'const rootGroups=childrenByParent.get(void 0)??[];'
const ROOT_GROUPS_TO = frag(
  'const rootGroups=childrenByParent.get(void 0)??[];',
  'const [workspaceWindow, setWorkspaceWindow] = (0, react.useState)(WORKSPACE_PAGE_SIZE);',
  'const workspaceLoadAt = (0, react.useRef)(0);',
  'const loadMoreWorkspaces = () => {',
  'const now = Date.now();',
  'if (now - workspaceLoadAt.current < 350) return;',
  'workspaceLoadAt.current = now;',
  'setWorkspaceWindow((windowSize) => windowSize + WORKSPACE_PAGE_SIZE);',
  '};',
  'const rootIndexOfGroup = (key) => {',
  'if (key === void 0) return -1;',
  'let rootKey = key;',
  'for (let owner = parents.get(rootKey); owner !== void 0; owner = parents.get(owner)) rootKey = owner;',
  'return rootGroups.findIndex((group) => group.key === rootKey);',
  '};',
  'const recentRootGroups = rootGroups;',
  'const revealRoot = rootGroups[rootIndexOfGroup(revealGroup)];',
  'const visibleRootGroups = recentRootGroups.slice(0, workspaceWindow);',
  'if (revealRoot && !visibleRootGroups.includes(revealRoot)) visibleRootGroups[visibleRootGroups.length - 1] = revealRoot;',
  'const hasMoreWorkspaces = visibleRootGroups.length < rootGroups.length;',
  'const workspaceMoreRef = (0, react.useRef)(null);',
)

const GROUP_ROWS_FROM = 'const groupRows=rootGroups.map(group=>renderGroup(group,0));'
const GROUP_ROWS_TO = 'const groupRows = visibleRootGroups.map(group => renderGroup(group, 0));'

// --- Dynamic per-project loading --------------------------------------------
// Per-project page state fed by the adapter's cmc:project-page events,
// cleared (with the workspace window) on cmc:harness so a previous scope's
// hasMore never drives this scope's rows.
const PROJECT_PAGES_FROM = 'const workspaceMoreRef = (0, react.useRef)(null);'
const PROJECT_PAGES_TO = frag(
  'const workspaceMoreRef = (0, react.useRef)(null);',
  'const [projectPages, setProjectPages] = (0, react.useState)({});',
  '(0, react.useEffect)(() => {',
  'const onProjectPage = (event) => {',
  'const detail = event?.detail || {};',
  'const path = typeof detail.path === "string" ? detail.path : "";',
  'if (!path) return;',
  'setProjectPages((pages) => ({ ...pages, [path]: { limit: detail.limit || 0, hasMore: detail.hasMore === true } }));',
  '};',
  'const onHarness = () => { setProjectPages({}); setWorkspaceWindow(WORKSPACE_PAGE_SIZE); };',
  'window.addEventListener("cmc:project-page", onProjectPage);',
  'window.addEventListener("cmc:harness", onHarness);',
  'return () => {',
  'window.removeEventListener("cmc:project-page", onProjectPage);',
  'window.removeEventListener("cmc:harness", onHarness);',
  '};',
  '}, []);',
)

const ADAPTER_PAGE_FROM = 'const sessionsExpanded=visible.hiddenCount===0;'
const ADAPTER_PAGE_TO = frag(
  'const sessionsExpanded=visible.hiddenCount===0;',
  'const adapterPage = projectPages[group.cwd ?? ""];',
  'const adapterHasMore = adapterPage?.hasMore === true;',
  'const adapterLimit = adapterPage?.limit ?? 0;',
)

const ROWKEYS_OVERFLOW_FROM = 'if(collapsed.hiddenCount>0)rowKeys.push(`overflow:${group.key}`);'
const ROWKEYS_OVERFLOW_TO = 'if (collapsed.hiddenCount > 0 || adapterHasMore) rowKeys.push(`overflow:${group.key}`);'

const ONTOGGLE_FROM = 'if(group.expanded)dropWatermarks(key=>withinGroupOf(parents,key,group.key));setGroupExpanded(group.key,!group.expanded)'
const ONTOGGLE_TO = 'if(group.expanded)dropWatermarks(key=>withinGroupOf(parents,key,group.key));if (!group.expanded) window.dispatchEvent(new CustomEvent("cmc:project-expand", { detail: { workspaceId: group.workspaceId ?? "", path: group.cwd ?? "" } }));setGroupExpanded(group.key,!group.expanded)'

const OVERFLOW_BUTTON_FROM = 'collapsed.hiddenCount>0&&(0,react_jsx_runtime.jsx)(`button`,{'
const OVERFLOW_BUTTON_TO = '(collapsed.hiddenCount > 0 || adapterHasMore) && (0,react_jsx_runtime.jsx)(`button`,{'

const OVERFLOW_ARIA_FROM = '"aria-expanded":sessionsExpanded,'
const OVERFLOW_ARIA_TO = '"aria-expanded":sessionsExpanded && !adapterHasMore,'

const OVERFLOW_CLICK_FROM = 'onClick:()=>{if(sessionsExpanded){dropWatermarks(key=>key===group.key);return}setStoredWatermarks(marks=>({...marks,[group.key]:visible.hiddenCount<=SESSION_WATERMARK_BASE?Infinity:watermark+SESSION_WATERMARK_BASE}));setWatermarkMotionKey(key=>key+1)}'
const OVERFLOW_CLICK_TO = frag(
  'onClick: () => {',
  'if (sessionsExpanded && !adapterHasMore) {',
  'dropWatermarks((key) => key === group.key);',
  'return;',
  '}',
  'const nextLimit = Math.max(Number.isFinite(watermark) ? watermark + SESSION_WATERMARK_BASE : 0, adapterLimit + SESSION_WATERMARK_BASE);',
  'window.dispatchEvent(new CustomEvent("cmc:project-more", { detail: { workspaceId: group.workspaceId ?? "", path: group.cwd ?? "", limit: nextLimit } }));',
  'if (sessionsExpanded) {',
  'setStoredWatermarks((marks) => ({ ...marks, [group.key]: Number.isFinite(watermark) ? watermark + SESSION_WATERMARK_BASE : Infinity }));',
  '} else {',
  'setStoredWatermarks((marks) => ({ ...marks, [group.key]: visible.hiddenCount <= SESSION_WATERMARK_BASE ? Infinity : watermark + SESSION_WATERMARK_BASE }));',
  '}',
  'setWatermarkMotionKey((key) => key + 1);',
  '}',
)

const OVERFLOW_LABEL_FROM = 'children:sessionsExpanded?t(`sessions.collapse`):t(`sessions.expand`,{n:visible.hiddenCount})'
const OVERFLOW_LABEL_TO = 'children:adapterHasMore ? t("sessions.expand", { n: visible.hiddenCount > 0 ? visible.hiddenCount : SESSION_WATERMARK_BASE }) : sessionsExpanded ? t("sessions.collapse") : t("sessions.expand", { n: visible.hiddenCount })'

// --- Sidebar sections: projects / running / pinned / recent --------------
// Inserted at the groupRows line, before SessionTree's return. Shortcut
// rows live outside AnimatedRows, whose rowKeys must be unique DOM
// data-row-key values (SessionNodeItem hardcodes session:<id>). The
// inline workspace overflow row (last AnimatedRows child) is defined at
// the end of the same block, before the return.
const SECTION_HEADING_CODE = frag(
  'const cmcSectionHeading = (sectionKey, labelKey) => (0, react_jsx_runtime.jsxs)("div", {',
  '"data-cmc-section-heading": sectionKey,',
  'draggable: true,',
  'onDragStart: (event) => {',
  'cmcSectionDragRef.current = sectionKey;',
  'setCmcSectionDragOver(null);',
  'try {',
  'event.dataTransfer.setData("text/plain", sectionKey);',
  'event.dataTransfer.effectAllowed = "move";',
  '} catch {}',
  '},',
  'onDragOver: (event) => {',
  'if (!cmcSectionDragRef.current || cmcSectionDragRef.current === sectionKey) return;',
  'event.preventDefault();',
  'event.dataTransfer.dropEffect = "move";',
  'if (cmcSectionDragOver !== sectionKey) setCmcSectionDragOver(sectionKey);',
  '},',
  'onDrop: (event) => {',
  'event.preventDefault();',
  'const sourceKey = event.dataTransfer?.getData?.("text/plain") || cmcSectionDragRef.current;',
  'cmcSectionDragAt.current = Date.now();',
  'cmcClearSectionDrag();',
  'if (sourceKey) cmcMoveSectionTo(sourceKey, sectionKey);',
  '},',
  'onDragEnd: () => {',
  'cmcSectionDragAt.current = Date.now();',
  'cmcClearSectionDrag();',
  '},',
  'style: { display: "flex", alignItems: "center", width: "100%", boxSizing: "border-box", background: cmcSectionDragOver === sectionKey ? "var(--dsw-alias-interactive-bg-hover)" : "transparent", cursor: "grab" },',
  'children: [',
  '(0, react_jsx_runtime.jsxs)("button", {',
  'type: "button",',
  '"data-cmc-section": sectionKey,',
  '"aria-expanded": cmcSectionsOpen[sectionKey],',
  'onClick: () => {',
  'if (Date.now() - cmcSectionDragAt.current < 300) return;',
  'cmcToggleSection(sectionKey);',
  '},',
  'onKeyDown: (event) => {',
  'if (!event.altKey) return;',
  'if (event.key === "ArrowUp") { event.preventDefault(); cmcMoveSection(sectionKey, -1); }',
  'else if (event.key === "ArrowDown") { event.preventDefault(); cmcMoveSection(sectionKey, 1); }',
  '},',
  'style: { display: "flex", alignItems: "center", gap: "6px", flex: "1 1 auto", minWidth: 0, boxSizing: "border-box", padding: "10px 4px 4px 12px", border: "none", background: "transparent", cursor: "pointer", textAlign: "left", fontSize: "12px", fontWeight: 600, color: "var(--dsw-alias-label-tertiary)", fontFamily: "inherit" },',
  'children: [',
  '(0, react_jsx_runtime.jsx)("span", {',
  'className: clsx(Rows_module_css_default.slot, Rows_module_css_default.chevron),',
  'children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconTriangleRightFillRegular, { className: clsx(Rows_module_css_default.arrow, cmcSectionsOpen[sectionKey] && Rows_module_css_default.arrowOpen) })',
  '}),',
  '(0, react_jsx_runtime.jsx)("span", { children: t(labelKey) })',
  ']',
  '})',
  ']',
  '});',
)

// Section-order state: read the durable-mirrored key at mount and again
// when the settings mirror seeds it late (new preview port), unless the
// user already reordered this session (dirty guard, same shape as the
// panels-unpinned restore in manage-group.mjs). The OLD block is the
// pre-seeded shape kept as the in-place upgrade anchor for bundles
// patched before the seeded re-read existed.
const SECTION_ORDER_READ_OLD = frag(
  'const cmcReadSectionOrder = () => {',
  'const defaults = ["projects", "active", "pinned", "recent"];',
  'try {',
  'const saved = JSON.parse(localStorage.getItem("cmc.dsh.sidebar-section-order") || "[]");',
  'const valid = Array.isArray(saved) ? saved.filter((key) => defaults.includes(key)) : [];',
  'return [...new Set(valid), ...defaults.filter((key) => !valid.includes(key))];',
  '} catch {',
  'return defaults;',
  '}',
  '};',
)
// Gen3 read: defaults gain completed after active; a stored
// pre-completed order (no completed key) gets completed inserted
// immediately after active instead of appended, while a stored order
// that already lists completed keeps the user's placement untouched.
const SECTION_ORDER_READ_NEW = frag(
  'const cmcReadSectionOrder = () => {',
  'const defaults = ["projects", "active", "completed", "pinned", "recent"];',
  'try {',
  'const saved = JSON.parse(localStorage.getItem("cmc.dsh.sidebar-section-order") || "[]");',
  'const valid = Array.isArray(saved) ? saved.filter((key) => defaults.includes(key)) : [];',
  'const merged = [...new Set(valid), ...defaults.filter((key) => !valid.includes(key) && key !== "completed")];',
  'if (!merged.includes("completed")) {',
  'const activeAt = merged.indexOf("active");',
  'merged.splice(activeAt >= 0 ? activeAt + 1 : merged.length, 0, "completed");',
  '}',
  'return merged;',
  '} catch {',
  'return defaults;',
  '}',
  '};',
)
const SECTION_ORDER_STATE_NEW = frag(
  SECTION_ORDER_READ_NEW,
  'const [cmcSectionOrder, setCmcSectionOrder] = (0, react.useState)(cmcReadSectionOrder);',
  'const cmcSectionOrderDirtyRef = (0, react.useRef)(false);',
  '(0, react.useEffect)(() => {',
  'const onSeeded = () => { if (!cmcSectionOrderDirtyRef.current) setCmcSectionOrder(cmcReadSectionOrder()); };',
  'window.addEventListener("cmc:settings-seeded", onSeeded);',
  'return () => { window.removeEventListener("cmc:settings-seeded", onSeeded); };',
  '}, []);',
  'const cmcPersistSectionOrder = (next) => {',
  'cmcSectionOrderDirtyRef.current = true;',
  'setCmcSectionOrder(next);',
  'try { localStorage.setItem("cmc.dsh.sidebar-section-order", JSON.stringify(next)); } catch {}',
  '};',
)
const SECTION_ORDER_STATE_OLD = frag(
  'const [cmcSectionOrder, setCmcSectionOrder] = (0, react.useState)(() => {',
  'const defaults = ["projects", "active", "pinned", "recent"];',
  'try {',
  'const saved = JSON.parse(localStorage.getItem("cmc.dsh.sidebar-section-order") || "[]");',
  'const valid = Array.isArray(saved) ? saved.filter((key) => defaults.includes(key)) : [];',
  'return [...new Set(valid), ...defaults.filter((key) => !valid.includes(key))];',
  '} catch {',
  'return defaults;',
  '}',
  '});',
  'const cmcPersistSectionOrder = (next) => {',
  'setCmcSectionOrder(next);',
  'try { localStorage.setItem("cmc.dsh.sidebar-section-order", JSON.stringify(next)); } catch {}',
  '};',
)

// Completed-unread section (Gen3): node.completed is completionUnread;
// running nodes stay in active only. Fresh insertions below carry these
// shapes directly; useCompletedUnreadSection rewrites the Gen2 shapes in
// already-patched bundles to the same forms.
const COMPLETED_OPEN_DEFAULTS_OLD = 'const defaults = { projects: true, active: true, pinned: true, recent: true };'
const COMPLETED_OPEN_DEFAULTS_NEW = 'const defaults = { projects: true, active: true, completed: true, pinned: true, recent: true };'
const COMPLETED_NODES_LINE = 'const cmcCompletedNodes = cmcLoadedNodes.filter((node) => node.completed === true && node.running !== true && !(node.runningSubagentCount > 0)).sort(cmcByRecency);'
const COMPLETED_SECTION_BLOCK = frag(
  'cmcCompletedNodes.length > 0 && (0, react_jsx_runtime.jsxs)("div", {',
  '"data-cmc-sidebar-section": "completed",',
  'style: { order: cmcSectionOrderValue("completed") },',
  'children: [cmcSectionHeading("completed", "cmc.section.completed"), cmcSectionsOpen.completed && cmcSectionRows("completed", cmcCompletedNodes)]',
  '}),',
)
const COMPLETED_PINNED_START = 'cmcPinnedNodes.length > 0 && (0, react_jsx_runtime.jsxs)("div", {'

const SECTIONS_CODE_TO = frag(
  GROUP_ROWS_TO,
  'const [cmcSectionsOpen, setCmcSectionsOpen] = (0, react.useState)(() => {',
  COMPLETED_OPEN_DEFAULTS_NEW,
  'try {',
  'const saved = JSON.parse(localStorage.getItem("cmc.dsh.sidebar-sections") || "{}");',
  'return { ...defaults, ...saved };',
  '} catch {',
  'return defaults;',
  '}',
  '});',
  'const cmcToggleSection = (key) => {',
  'const next = { ...cmcSectionsOpen, [key]: !cmcSectionsOpen[key] };',
  'setCmcSectionsOpen(next);',
  'try { localStorage.setItem("cmc.dsh.sidebar-sections", JSON.stringify(next)); } catch {}',
  '};',
  SECTION_ORDER_STATE_NEW,
  'const cmcMoveSection = (key, delta) => {',
  'const from = cmcSectionOrder.indexOf(key);',
  'const to = from + delta;',
  'if (from < 0 || to < 0 || to >= cmcSectionOrder.length) return;',
  'const next = [...cmcSectionOrder];',
  '[next[from], next[to]] = [next[to], next[from]];',
  'cmcPersistSectionOrder(next);',
  '};',
  'const cmcMoveSectionTo = (key, targetKey) => {',
  'if (!cmcSectionOrder.includes(key) || !cmcSectionOrder.includes(targetKey) || key === targetKey) return;',
  'const next = cmcSectionOrder.filter((item) => item !== key);',
  'next.splice(next.indexOf(targetKey), 0, key);',
  'cmcPersistSectionOrder(next);',
  '};',
  'const [cmcSectionDragOver, setCmcSectionDragOver] = (0, react.useState)(null);',
  'const cmcSectionDragRef = (0, react.useRef)(null);',
  'const cmcSectionDragAt = (0, react.useRef)(0);',
  'const cmcSectionOrderValue = (key) => {',
  'const mine = cmcSectionOrder.indexOf(key);',
  'const projects = cmcSectionOrder.indexOf("projects");',
  'return mine < projects ? mine - cmcSectionOrder.length : mine + 1;',
  '};',
  'const cmcClearSectionDrag = () => {',
  'cmcSectionDragRef.current = null;',
  'if (cmcSectionDragOver !== null) setCmcSectionDragOver(null);',
  '};',
  'const [cmcRecentWindow, setCmcRecentWindow] = (0, react.useState)(10);',
  '(0, react.useEffect)(() => {',
  'const onHarness = () => { setCmcRecentWindow(10); };',
  'window.addEventListener("cmc:harness", onHarness);',
  'return () => { window.removeEventListener("cmc:harness", onHarness); };',
  '}, []);',
  'const cmcArchivedIds = new Set(rowState.archivedSessionIds ?? []);',
  'const cmcPinnedIds = new Set(rowState.pinnedSessionIds ?? []);',
  'const cmcLoadedNodes = list.ids.flatMap((id) => {',
  'const summary = list.byId[id];',
  'return summary !== void 0 && !summary.blank && sessionVisible(summary, current, cmcArchivedIds, rowState.archivedFilter) ? [sessionNode(summary, list, statuses, cmcPinnedIds, cmcArchivedIds)] : [];',
  '});',
  'const cmcRecencyOrder = new Map(orderByRecency(cmcLoadedNodes.map((node) => node.id), list.byId).map((id, index) => [id, index]));',
  'const cmcByRecency = (a, b) => (cmcRecencyOrder.get(a.id) ?? cmcRecencyOrder.size) - (cmcRecencyOrder.get(b.id) ?? cmcRecencyOrder.size);',
  'const cmcPinnedOrder = new Map((rowState.pinnedSessionIds ?? []).map((id, index) => [id, index]));',
  'const cmcActiveNodes = cmcLoadedNodes.filter((node) => node.running === true || node.runningSubagentCount > 0).sort(cmcByRecency);',
  COMPLETED_NODES_LINE,
  'const cmcPinnedNodes = cmcLoadedNodes.filter((node) => node.pinned).sort((a, b) => (cmcPinnedOrder.get(a.id) ?? 0) - (cmcPinnedOrder.get(b.id) ?? 0));',
  'const cmcRecentNodesAll = cmcLoadedNodes.filter((node) => !node.pinned).sort(cmcByRecency);',
  'const cmcRecentNodes = cmcRecentNodesAll.slice(0, cmcRecentWindow);',
  'const cmcRenderSectionRow = (node, sectionKey) => (0, react_jsx_runtime.jsx)(SessionNodeItem, {',
  'node,',
  'currentId: current,',
  'now,',
  'onOpen: open,',
  'onRenameRequest: onSessionRenameRequest,',
  'renderSlot,',
  'renderFactorySlot,',
  'useContextMenuOpener,',
  'useContextMenu,',
  'home,',
  'useSessionAccess,',
  't',
  '}, `${sectionKey}:${node.id}`);',
  SECTION_HEADING_CODE,
  'const cmcSectionRows = (sectionKey, nodes) => nodes.map((node) => cmcRenderSectionRow(node, sectionKey));',
  'const cmcProjectsHeading = groups.length > 0 ? cmcSectionHeading("projects", "cmc.section.projects") : null;',
  'const cmcShortcutSections = (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, {',
  'children: [',
  'cmcActiveNodes.length > 0 && (0, react_jsx_runtime.jsxs)("div", {',
  '"data-cmc-sidebar-section": "active",',
  'style: { order: cmcSectionOrderValue("active") },',
  'children: [cmcSectionHeading("active", "cmc.section.active"), cmcSectionsOpen.active && cmcSectionRows("active", cmcActiveNodes)]',
  '}),',
  COMPLETED_SECTION_BLOCK,
  'cmcPinnedNodes.length > 0 && (0, react_jsx_runtime.jsxs)("div", {',
  '"data-cmc-sidebar-section": "pinned",',
  'style: { order: cmcSectionOrderValue("pinned") },',
  'children: [cmcSectionHeading("pinned", "cmc.section.pinned"), cmcSectionsOpen.pinned && cmcSectionRows("pinned", cmcPinnedNodes)]',
  '}),',
  'cmcRecentNodesAll.length > 0 && (0, react_jsx_runtime.jsxs)("div", {',
  '"data-cmc-sidebar-section": "recent",',
  'style: { order: cmcSectionOrderValue("recent") },',
  'children: [',
  'cmcSectionHeading("recent", "cmc.section.recent"),',
  'cmcSectionsOpen.recent && cmcSectionRows("recent", cmcRecentNodes),',
  'cmcSectionsOpen.recent && cmcRecentNodesAll.length > cmcRecentNodes.length && (0, react_jsx_runtime.jsx)("button", {',
  'type: "button",',
  'className: WorkspaceBrowser_module_css_default.sessionOverflowButton,',
  '"data-cmc-recent-more": "",',
  'onClick: () => setCmcRecentWindow((windowSize) => windowSize + 10),',
  'children: t("sessions.expand", { n: cmcRecentNodesAll.length - cmcRecentNodes.length })',
  '})',
  ']',
  '})',
  ']',
  '});',
  'const cmcWorkspaceOverflow = cmcSectionsOpen.projects && hasMoreWorkspaces ? (0, react_jsx_runtime.jsx)("button", {',
  'ref: workspaceMoreRef,',
  'type: "button",',
  'className: WorkspaceBrowser_module_css_default.sessionOverflowButton,',
  '"data-row-key": "workspaces-overflow",',
  '"data-workspace-overflow": "",',
  'onClick: loadMoreWorkspaces,',
  'children: t("workspaces.more", { n: rootGroups.length - visibleRootGroups.length })',
  '}, "workspaces-overflow") : null;',
  'if (cmcWorkspaceOverflow) rowKeys.push("workspaces-overflow");',
)

// SessionTree return edits: projects heading before AnimatedRows (gated by
// the projects section), inline overflow as the last AnimatedRows child,
// shortcut sections after AnimatedRows inside HoverCardGroup. rc1 has no
// trailing fade span.
const HEADING_FROM = ',"aria-hidden":`true`}),(0,react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives_client.AnimatedRows,{'
const HEADING_TO = ',"aria-hidden":`true`}), cmcProjectsHeading, cmcSectionsOpen.projects && (0,react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives_client.AnimatedRows,{'
const TAIL_FROM = 'groupRows]})]})}'
const TAIL_TO = 'groupRows, cmcWorkspaceOverflow]}), cmcShortcutSections]})}'

// --- Locales ---------------------------------------------------------------
// rc1 dictionaries use backtick values with no spaces; the inserted
// entries use the spaced double-quoted form (valid in the same object).

const WORKSPACE_LOCALES = [
  ['"sessions.collapse":`收起`', '"workspaces.more": "展开其余 {n} 个项目"'],
  ['"sessions.collapse":`Show less`', '"workspaces.more": "Show {n} more workspaces"'],
  ['"sessions.collapse":`折りたたむ`', '"workspaces.more": "さらに{n}件のワークスペースを表示"'],
  ['"sessions.expand":`Mostrar {n} más sesiones`', '"workspaces.more": "Mostrar {n} espacios de trabajo más"'],
  ['"sessions.collapse":`Afficher moins`', '"workspaces.more": "Afficher {n} espaces de travail supplémentaires"'],
  ['"sessions.collapse":`Weniger anzeigen`', '"workspaces.more": "Weitere Arbeitsbereiche anzeigen {n}"'],
  ['"sessions.collapse":`Показать меньше`', '"workspaces.more": "Показать ещё {n} рабочих пространств"'],
  ['"sessions.expand":`Mostrar mais {n} sessões`', '"workspaces.more": "Mostrar mais {n} espaços de trabalho"'],
]

function patchLocales(source) {
  let next = source
  const present = next.split('"workspaces.more":').length - 1
  if (present === WORKSPACE_LOCALES.length) return next
  if (present !== 0) throw new Error(`DSH workspace pagination patch: partially applied locale entries (${present}/${WORKSPACE_LOCALES.length})`)
  for (const [from, entry] of WORKSPACE_LOCALES) {
    next = replaceOnce(next, from, `${from},${entry}`, 'workspaces.more locale entry')
  }
  return next
}

const SECTION_LOCALES = [
  ['"workspaces.more": "展开其余 {n} 个项目"', ['"cmc.section.projects": "项目"', '"cmc.section.active": "进行中"', '"cmc.section.completed": "已完成未读"', '"cmc.section.pinned": "置顶会话"', '"cmc.section.recent": "最近会话"', '"cmc.section.moveUp": "上移分组"', '"cmc.section.moveDown": "下移分组"']],
  ['"workspaces.more": "Show {n} more workspaces"', ['"cmc.section.projects": "Projects"', '"cmc.section.active": "Running"', '"cmc.section.completed": "Completed unread"', '"cmc.section.pinned": "Pinned sessions"', '"cmc.section.recent": "Recent sessions"', '"cmc.section.moveUp": "Move section up"', '"cmc.section.moveDown": "Move section down"']],
  ['"workspaces.more": "さらに{n}件のワークスペースを表示"', ['"cmc.section.projects": "プロジェクト"', '"cmc.section.active": "実行中"', '"cmc.section.completed": "完了済み・未読"', '"cmc.section.pinned": "ピン留めしたセッション"', '"cmc.section.recent": "最近のセッション"', '"cmc.section.moveUp": "セクションを上に移動"', '"cmc.section.moveDown": "セクションを下に移動"']],
  ['"workspaces.more": "Mostrar {n} espacios de trabajo más"', ['"cmc.section.projects": "Proyectos"', '"cmc.section.active": "En curso"', '"cmc.section.completed": "Completadas sin leer"', '"cmc.section.pinned": "Sesiones fijadas"', '"cmc.section.recent": "Sesiones recientes"', '"cmc.section.moveUp": "Mover sección hacia arriba"', '"cmc.section.moveDown": "Mover sección hacia abajo"']],
  ['"workspaces.more": "Afficher {n} espaces de travail supplémentaires"', ['"cmc.section.projects": "Projets"', '"cmc.section.active": "En cours"', '"cmc.section.completed": "Terminées non lues"', '"cmc.section.pinned": "Sessions épinglées"', '"cmc.section.recent": "Sessions récentes"', '"cmc.section.moveUp": "Déplacer la section vers le haut"', '"cmc.section.moveDown": "Déplacer la section vers le bas"']],
  ['"workspaces.more": "Weitere Arbeitsbereiche anzeigen {n}"', ['"cmc.section.projects": "Projekte"', '"cmc.section.active": "Laufend"', '"cmc.section.completed": "Abgeschlossene ungelesene Sitzungen"', '"cmc.section.pinned": "Angepinnte Sitzungen"', '"cmc.section.recent": "Aktuelle Sitzungen"', '"cmc.section.moveUp": "Abschnitt nach oben verschieben"', '"cmc.section.moveDown": "Abschnitt nach unten verschieben"']],
  ['"workspaces.more": "Показать ещё {n} рабочих пространств"', ['"cmc.section.projects": "Проекты"', '"cmc.section.active": "В работе"', '"cmc.section.completed": "Завершённые непрочитанные сессии"', '"cmc.section.pinned": "Закреплённые сессии"', '"cmc.section.recent": "Недавние сессии"', '"cmc.section.moveUp": "Переместить раздел вверх"', '"cmc.section.moveDown": "Переместить раздел вниз"']],
  ['"workspaces.more": "Mostrar mais {n} espaços de trabalho"', ['"cmc.section.projects": "Projetos"', '"cmc.section.active": "Em andamento"', '"cmc.section.completed": "Concluídas não lidas"', '"cmc.section.pinned": "Sessões fixadas"', '"cmc.section.recent": "Sessões recentes"', '"cmc.section.moveUp": "Mover seção para cima"', '"cmc.section.moveDown": "Mover seção para baixo"']],
]

function patchSectionLocales(source) {
  let next = source
  const present = next.split('"cmc.section.projects":').length - 1
  if (present === SECTION_LOCALES.length) return next
  if (present !== 0) throw new Error(`DSH workspace pagination patch: partially applied section locale entries (${present}/${SECTION_LOCALES.length})`)
  for (const [from, labels] of SECTION_LOCALES) {
    next = replaceOnce(next, from, `${from},${labels.join(',')}`, 'cmc.section locale entry')
  }
  return next
}

// Bundles carrying cmc.section.* without the move labels (inserted after
// each locale's recent label, unique per dictionary).
function patchSectionMoveLocales(source) {
  let next = source
  if (!next.includes('"cmc.section.projects":')) return next
  const present = next.split('"cmc.section.moveUp":').length - 1
  if (present === SECTION_LOCALES.length) return next
  if (present !== 0) throw new Error(`DSH workspace pagination patch: partially applied section move locale entries (${present}/${SECTION_LOCALES.length})`)
  for (const [, labels] of SECTION_LOCALES) {
    const recent = labels[4]
    next = replaceOnce(next, recent, `${recent},${labels[5]},${labels[6]}`, 'cmc.section move locale entry')
  }
  return next
}

const COMPLETED_LOCALES = [
  ['"cmc.section.active": "进行中"', '"cmc.section.completed": "已完成未读"'],
  ['"cmc.section.active": "Running"', '"cmc.section.completed": "Completed unread"'],
  ['"cmc.section.active": "実行中"', '"cmc.section.completed": "完了済み・未読"'],
  ['"cmc.section.active": "En curso"', '"cmc.section.completed": "Completadas sin leer"'],
  ['"cmc.section.active": "En cours"', '"cmc.section.completed": "Terminées non lues"'],
  ['"cmc.section.active": "Laufend"', '"cmc.section.completed": "Abgeschlossene ungelesene Sitzungen"'],
  ['"cmc.section.active": "В работе"', '"cmc.section.completed": "Завершённые непрочитанные сессии"'],
  ['"cmc.section.active": "Em andamento"', '"cmc.section.completed": "Concluídas não lidas"'],
]

// Bundles patched before the completed-unread section carry cmc.section.*
// without its label (inserted after each locale's active label).
function patchCompletedLocales(source) {
  let next = source
  if (!next.includes('"cmc.section.projects":')) return next
  const present = next.split('"cmc.section.completed":').length - 1
  if (present === COMPLETED_LOCALES.length) return next
  if (present !== 0) throw new Error(`DSH workspace pagination patch: partially applied completed locale entries (${present}/${COMPLETED_LOCALES.length})`)
  for (const [from, entry] of COMPLETED_LOCALES) {
    next = replaceOnce(next, from, `${from},${entry}`, 'cmc.section.completed locale entry')
  }
  return next
}

// Rewrite the Gen2 section shapes in already-patched bundles to Gen3.
// Every step is guarded so fresh Gen3 insertions no-op and an interrupted
// run can simply be replayed.
function useCompletedUnreadSection(source) {
  let next = source
  if (next.includes(COMPLETED_OPEN_DEFAULTS_OLD)) {
    next = replaceOnce(next, COMPLETED_OPEN_DEFAULTS_OLD, COMPLETED_OPEN_DEFAULTS_NEW, 'completed section open default')
  } else if (!next.includes(COMPLETED_OPEN_DEFAULTS_NEW)) {
    throw new Error('DSH workspace pagination patch: anchor missing for completed section open default')
  }
  if (next.includes(SECTION_ORDER_READ_OLD)) {
    next = replaceOnce(next, SECTION_ORDER_READ_OLD, SECTION_ORDER_READ_NEW, 'completed section order reader')
  } else if (!next.includes(SECTION_ORDER_READ_NEW)) {
    throw new Error('DSH workspace pagination patch: anchor missing for completed section order reader')
  }
  if (!next.includes(COMPLETED_NODES_LINE)) {
    next = replaceOnce(next, 'const cmcActiveNodes = cmcLoadedNodes.filter((node) => node.running === true || node.runningSubagentCount > 0).sort(cmcByRecency);', `const cmcActiveNodes = cmcLoadedNodes.filter((node) => node.running === true || node.runningSubagentCount > 0).sort(cmcByRecency);\n${COMPLETED_NODES_LINE}`, 'completed-unread nodes classification')
  }
  if (!next.includes('cmcSectionHeading("completed", "cmc.section.completed")')) {
    next = replaceOnce(next, COMPLETED_PINNED_START, `${COMPLETED_SECTION_BLOCK}\n${COMPLETED_PINNED_START}`, 'completed-unread shortcut section')
  }
  return next
}

// --- Shared workspace section scroller --------------------------------------
// treeBody becomes the scroller for headings + shortcut rows + projects,
// and the AnimatedRows .list gives up its own flex sizing, so sections
// fold/scroll as one column. In rc1 the CSS text is the
// WorkspaceBrowser.module.css meta stylesheet entry, ending right before
// the Rows.module.css entry.
const SECTION_SCROLL_CSS = '.cmc-workspace-section-scroll.cmc-workspace-section-scroll{overflow:auto;scrollbar-gutter:stable}.cmc-workspace-section-scroll .cmc-workspace-section-projects{flex:none;overflow:visible;scrollbar-gutter:auto;padding-bottom:0}'
const CSS_TAIL_FROM = 'transition:none}}`},"src/client/rows/Rows.module.css"'
const CSS_TAIL_TO = `transition:none}}${SECTION_SCROLL_CSS}\`},"src/client/rows/Rows.module.css"`

function useWorkspaceSectionScroll(source) {
  if (source.includes('"cmc-workspace-section-scroll")') && source.includes('"cmc-workspace-section-projects"') && source.includes('.cmc-workspace-section-scroll.cmc-workspace-section-scroll{')) return source
  let next = replaceOnceWithin(source, 'function SessionTree(', 'function FlatList(',
    'clsx(WorkspaceBrowser_module_css_default.treeBody,WorkspaceBrowser_module_css_default.wide)',
    'clsx(WorkspaceBrowser_module_css_default.treeBody,WorkspaceBrowser_module_css_default.wide, "cmc-workspace-section-scroll")',
    'workspace section scroll area')
  next = replaceOnce(next, 'clsx(WorkspaceBrowser_module_css_default.list,workspaceDropAtListStart&&WorkspaceBrowser_module_css_default.listTopDropActive)',
    'clsx(WorkspaceBrowser_module_css_default.list, "cmc-workspace-section-projects", workspaceDropAtListStart&&WorkspaceBrowser_module_css_default.listTopDropActive)',
    'project rows in shared scroll area')
  next = replaceOnce(next, CSS_TAIL_FROM, CSS_TAIL_TO, 'shared workspace scrolling styles')
  return next
}

// --- Hide unsent draft (blank) rows and synthetic gw-UUID placeholders -------
// rc1 sessionVisible keeps the current blank row visible; CMC hides every
// blank row. The subagent/side exclusion upstream of it is kept verbatim.
// The gateway adapter also mints a synthetic placeholder id per pending
// create (`gw-${crypto.randomUUID()}`, gateway-adapter.ts pendingCreates);
// typing the first prompt flips that placeholder to blank=false before the
// real create resolves, so blank filtering alone would surface an unnamed
// `session:gw-<uuid>` row next to the real session. Exclude exactly that
// shape -- anchored `gw-` plus a standard UUID, nothing looser -- so real
// session ids (including any gw-prefixed non-UUID id) are never matched.
const GW_PLACEHOLDER_CLAUSE = 'if(/^gw-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(session.id))return false;'
const DRAFT_BLANK_FROM = 'if(session.blank&&session.id!==current)return false;'
const DRAFT_BLANK_TO = `if(session.blank)return false;${GW_PLACEHOLDER_CLAUSE}`
const DRAFT_BLANK_DONE = `if(session.origin===\`subagent\`||session.origin===\`side\`)return false;if(session.blank)return false;${GW_PLACEHOLDER_CLAUSE}`
const DRAFT_BLANK_PREVIOUS_DONE = 'if(session.origin===`subagent`||session.origin===`side`)return false;if(session.blank)return false;'

function useHiddenDraftBlankRows(source) {
  if (source.includes(DRAFT_BLANK_FROM)) return replaceOnce(source, DRAFT_BLANK_FROM, DRAFT_BLANK_TO, 'hide unsent draft blank rows')
  if (source.includes(DRAFT_BLANK_DONE)) return source
  if (source.includes(DRAFT_BLANK_PREVIOUS_DONE)) return replaceOnce(source, DRAFT_BLANK_PREVIOUS_DONE, DRAFT_BLANK_DONE, 'hide synthetic gw-UUID placeholder rows')
  throw new Error('DSH workspace pagination patch: anchor missing for hide unsent draft blank rows')
}

function patchWorkspace(source) {
  const hasOuter = source.includes('WORKSPACE_PAGE_SIZE') && source.includes('visibleRootGroups') && source.includes('"workspaces.more"')
  const hasDynamic = source.includes('cmc:project-expand')
  const hasSections = source.includes('data-cmc-section')
  const hasSectionOrder = source.includes('cmc.dsh.sidebar-section-order')
  if (hasSections && !source.includes('cmcWorkspaceOverflow')) throw new Error('DSH workspace pagination patch: partially applied sidebar sections (inline overflow row missing)')
  let next = source
  if (!hasOuter) {
    if (source.includes('WORKSPACE_PAGE_SIZE') || source.includes('visibleRootGroups')) throw new Error('DSH workspace pagination patch: partially applied outer pagination')
    next = replaceOnce(next, PAGE_CONSTANT_FROM, PAGE_CONSTANT_TO, 'outer page size constant')
    next = replaceOnce(next, ROOT_GROUPS_FROM, ROOT_GROUPS_TO, 'outer workspace window in SessionTree')
    next = replaceOnce(next, GROUP_ROWS_FROM, GROUP_ROWS_TO, 'render only the visible outer page')
    next = patchLocales(next)
  }
  if (!hasDynamic) {
    next = replaceOnce(next, PROJECT_PAGES_FROM, PROJECT_PAGES_TO, 'per-project page state in SessionTree')
    next = replaceOnce(next, ADAPTER_PAGE_FROM, ADAPTER_PAGE_TO, 'adapter hasMore per group')
    next = replaceOnce(next, ROWKEYS_OVERFLOW_FROM, ROWKEYS_OVERFLOW_TO, 'overflow row key for adapter hasMore')
    next = replaceOnce(next, ONTOGGLE_FROM, ONTOGGLE_TO, 'expand event on project toggle')
    next = replaceOnce(next, OVERFLOW_BUTTON_FROM, OVERFLOW_BUTTON_TO, 'overflow button for adapter hasMore')
    next = replaceOnce(next, OVERFLOW_ARIA_FROM, OVERFLOW_ARIA_TO, 'overflow aria-expanded with adapter hasMore')
    next = replaceOnce(next, OVERFLOW_CLICK_FROM, OVERFLOW_CLICK_TO, 'overflow click loads next project page')
    next = replaceOnce(next, OVERFLOW_LABEL_FROM, OVERFLOW_LABEL_TO, 'overflow label with adapter hasMore')
  }
  if (!hasSections) {
    next = replaceOnce(next, GROUP_ROWS_TO, SECTIONS_CODE_TO, 'sidebar sections classification in SessionTree')
    next = replaceOnce(next, HEADING_FROM, HEADING_TO, 'projects heading before AnimatedRows')
    next = replaceOnce(next, TAIL_FROM, TAIL_TO, 'shortcut sections tail in SessionTree return')
    next = patchSectionLocales(next)
  } else if (!hasSectionOrder) {
    throw new Error('DSH workspace pagination patch: section-order upgrade anchor missing (bundle carries pre-order sections in an unsupported form)')
  } else if (!source.includes('cmcReadSectionOrder')) {
    next = replaceOnce(next, SECTION_ORDER_STATE_OLD, SECTION_ORDER_STATE_NEW, 'section order settings-seeded re-read')
  }
  next = useCompletedUnreadSection(next)
  next = patchCompletedLocales(next)
  next = useWorkspaceSectionScroll(next)
  next = patchSectionMoveLocales(next)
  return useHiddenDraftBlankRows(next)
}

/**
 * Patch one copied DSH client bundle in place.
 *
 * @param module - scanPackages module record (`{ id, ... }`) or the module id string.
 * @param file - path of the copied `client.js` to rewrite.
 * @returns true when the file was changed, false when already patched or not the workspace module.
 */
export function applyWorkspacePaginationPatch(module, file) {
  const id = typeof module === 'string' ? module : module?.id ?? module?.name ?? ''
  if (id !== WORKSPACE_MODULE) return false
  const source = fs.readFileSync(file, 'utf8')
  if (!source.includes('function SessionTree(')) throw new Error('DSH workspace pagination patch: SessionTree anchor missing')
  const next = patchWorkspace(source)
  if (next === source) return false
  fs.writeFileSync(file, next)
  return true
}

export default applyWorkspacePaginationPatch
