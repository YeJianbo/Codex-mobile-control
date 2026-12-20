/**
 * Endpoint/action routing table between the three channels:
 * - gateway business channel (GLOBAL_ACTIONS / SESSION_ACTIONS grants
 *   served over the gateway WebSocket + HTTP bridge),
 * - native DSH passthrough (capability-derived NATIVE_* grants),
 * - local direct sidecars (LOCAL_AGENT_HARNESSES scopes owned by the
 *   desktopLocalAgentTransport sidecar; codex/deepseek stay separate).
 * Only endpoints the adapter actually implements are granted, so
 * unsupported affordances stay hidden instead of failing.
 */

const LOCAL_AGENT_HARNESSES = new Set(['claude', 'antigravity', 'grok', 'hermes', 'opencode', 'zcode', 'pi', 'commandcode', 'acp'])

const unwrapArgs = (payload: any): any => payload?.args?.request ?? payload?.request ?? payload?.args ?? payload ?? {}
// Access grants for the remoteAccess/follow baseline: only endpoints this
// adapter actually implements, globally and per session. Unimplemented Host
// operations (queue edits, directory picking) stay ungranted so their UI
// affordances stay hidden instead of failing. Goal verbs,
// session/attachment reads and the fileUploads/upload fallback are granted
// because the goal bar, image loading and composer uploads need them.
// The sessionStatus/follow stream (global) backs the read/unread menu
// item's ready state; sessionStatus/mark is granted per session below.
const GLOBAL_ACTIONS = ['settings/describe', 'settings/mutate', 'settings/update', 'pluginInventory/list', 'pluginManager/listPlugins', 'pluginManager/listBundles', 'pluginManager/setPluginEnabled', 'pluginManager/setBundleEnabled', 'session/cancel', 'session/prompt', 'session/create', 'session/selectModel', 'session/list', 'session/page', 'session/follow', 'session/control', 'session/modelCatalog', 'session/projections', 'session/search', 'session/attachment', 'sessionStatus/follow', 'fileUploads/upload', 'goals/get', 'goals/create', 'goals/edit', 'goals/pause', 'goals/resume', 'goals/clear', 'goals/complete']
const SESSION_ACTIONS = ['session/cancel', 'session/prompt', 'session/selectModel', 'session/attachment', 'fileUploads/upload', 'goals/get', 'goals/create', 'goals/edit', 'goals/pause', 'goals/resume', 'goals/clear', 'goals/complete']
// Right-click menu actions served over the gateway thread channel
// (PATCH title, POST archive/unarchive/fork/read/unread). Granted per
// session in sessionActionsFor (never in native scope, never for pending
// creates; fork additionally only for harnesses the gateway can fork).
// `workspace/delete` is deliberately absent: the gateway has no
// registration-only project removal, and a client-local hide would
// silently diverge from every other client.
const SESSION_MENU_ACTIONS = ['session/rename', 'session/fork', 'sessionStatus/mark', 'workspace/archiveSession', 'workspace/unarchiveSession']
// Project-row menu actions granted per workspace resource: rename is
// adapter-persisted (all scopes); archiveAllSessions archives each
// member through the gateway (non-native scopes only).
const WORKSPACE_MENU_ACTIONS = ['workspace/rename', 'workspace/archiveAllSessions']
// Pin grants follow the Web rule (console setThreadPinned): codex threads
// always, other harnesses only when the gateway advertises
// harness-thread-pins. Granted per session in sessionActionsFor below.
const PIN_ACTIONS = ['workspace/pinSession', 'workspace/unpinSession']
// Native-mode grants are capability-derived at enter time (see
// nativeGlobalActions): only operations the bridge Host actually serves
// are granted, so unsupported affordances stay hidden instead of failing.
// The plugin inventory surfaces ride the preview-server scan in both
// scopes (the page, its bundles and its toggles are served by the
// adapter cases, not by the native Host), so they are granted here too.
const NATIVE_SESSION_ACTIONS = ['session/cancel', 'session/prompt', 'session/selectModel', 'session/attachment']
const PLUGIN_ACTIONS = ['pluginInventory/list', 'pluginManager/listPlugins', 'pluginManager/listBundles', 'pluginManager/setPluginEnabled', 'pluginManager/setBundleEnabled']
const NATIVE_GOAL_ACTIONS = ['goals/get', 'goals/create', 'goals/edit', 'goals/pause', 'goals/resume', 'goals/clear', 'goals/complete']
const NATIVE_CALL_ENDPOINTS = new Set(['session/list', 'session/page', 'session/create', 'session/modelCatalog', 'session/selectModel', 'session/prompt', 'session/cancel', 'session/search', 'session/projections', 'commands/execute', ...NATIVE_GOAL_ACTIONS])

export { LOCAL_AGENT_HARNESSES, unwrapArgs, GLOBAL_ACTIONS, SESSION_ACTIONS, SESSION_MENU_ACTIONS, WORKSPACE_MENU_ACTIONS, PIN_ACTIONS, NATIVE_SESSION_ACTIONS, NATIVE_GOAL_ACTIONS, NATIVE_CALL_ENDPOINTS, PLUGIN_ACTIONS }
