const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('codexShell', {
  retry: () => ipcRenderer.send('shell:retry'),
  // Stop then start the background services. Separate from retry: retry only
  // starts what is missing, restart also replaces a hung or stale process.
  restartServices: () => ipcRenderer.send('shell:restart-services'),
  openLogs: () => ipcRenderer.send('shell:open-logs'),
  health: () => ipcRenderer.invoke('shell:health'),
  quit: () => ipcRenderer.send('shell:quit'),
});

// Desktop titlebar bridge (Windows Electron shell only; absent in a
// browser, where the DSH page simply has no window bar). The main
// process re-validates the sender and every payload: menu requests
// carry only an allowlisted id plus the trigger rect, and the overlay
// theme carries only a dark flag plus a sampled background color.
contextBridge.exposeInMainWorld('dshChrome', {
  popupMenu: (request) => ipcRenderer.send('window:popup-menu', request),
  setOverlayTheme: (theme) => ipcRenderer.send('window:set-overlay-theme', theme),
  toggleMaximize: () => ipcRenderer.send('window:toggle-maximize'),
  getState: () => ipcRenderer.invoke('window:get-state'),
  onStateChange: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('window:state', listener);
    return () => ipcRenderer.removeListener('window:state', listener);
  },
});

// DSH chat renderer bridge: the gateway token never reaches the renderer.
// Main issues short-lived WS tickets and proxies the routes each control uses.
contextBridge.exposeInMainWorld('dshChat', {
  ticket: () => ipcRenderer.invoke('chat:ticket'),
  api: (method, path, body) => ipcRenderer.invoke('chat:api', {method, path, body}),
  // @cmc/huddle controlled stream: main owns the never-ending gateway SSE
  // (chat:api cannot carry it); snapshots arrive as raw SSE data strings.
  huddleStreamStart: () => ipcRenderer.invoke('huddle:stream-start'),
  huddleStreamStop: () => ipcRenderer.invoke('huddle:stream-stop'),
  onHuddleStreamEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('huddle:stream-event', listener);
    return () => ipcRenderer.removeListener('huddle:stream-event', listener);
  },
  onHuddleStreamEnd: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('huddle:stream-end', listener);
    return () => ipcRenderer.removeListener('huddle:stream-end', listener);
  },
  upload: (upload) => ipcRenderer.invoke('chat:upload', upload),
  attachment: (kind, id) => ipcRenderer.invoke('chat:attachment', {kind, id}),
  uiNoticeGet: () => ipcRenderer.invoke('ui-notice:get'),
  uiNoticeSet: (value) => ipcRenderer.invoke('ui-notice:set', {value}),
  // Durable settings document (per-install JSON in userData): served
  // namespace user values, disabled-plugin registration ids, mirrored
  // localStorage entries. Survives preview-port changes and restarts.
  settingsStoreGet: () => ipcRenderer.invoke('dsh-settings:get'),
  settingsStoreSet: (doc) => ipcRenderer.invoke('dsh-settings:set', {doc}),
  // Client-plugin inventory/启停 from the preview server's scan
  // (registration ids), persisted in the same settings document.
  pluginInventory: () => ipcRenderer.invoke('dsh-settings:plugin-inventory'),
  pluginSetEnabled: (id, enabled) => ipcRenderer.invoke('dsh-settings:plugin-set-enabled', {id, enabled}),
  // Local-file preview grant (project-scoped, issued by the gateway).
  previewFileGrant: (path) => ipcRenderer.invoke('preview:file-grant', {path}),
  // Local Office -> PDF conversion for the DSH officeKit/render adapter
  // endpoint. Bytes only: main converts locally and returns PDF bytes.
  officePdf: (data, name) => ipcRenderer.invoke('preview:office-pdf', {data, name}),
  // Native DSH passthrough (DeepSeek Harness scope only): the main process
  // owns the native Host connection and its token; every call returns an
  // {ok, value|code, message} envelope so an unavailable host surfaces a
  // readable error instead of an Electron invoke rejection. Follow frames
  // and session-list/interaction pushes arrive on onNativeEvent.
  nativeEnter: () => ipcRenderer.invoke('dsh-native:enter'),
  nativeExit: () => ipcRenderer.invoke('dsh-native:exit'),
  nativeCall: (op, payload) => ipcRenderer.invoke('dsh-native:call', {op, payload}),
  nativeFollowOpen: (followId, sessionId) => ipcRenderer.invoke('dsh-native:follow-open', {followId, sessionId}),
  nativeFollowClose: (followId) => ipcRenderer.send('dsh-native:follow-close', {followId}),
  onNativeEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('dsh-native:event', listener);
    return () => ipcRenderer.removeListener('dsh-native:event', listener);
  },
  // Local Codex sidecar (Codex scope only): the main process owns the
  // sidecar child, its Node/script paths and its IPC token; every call
  // returns an {ok, value|code, message} envelope. Projected GatewayEvents
  // and sidecar-exit notices arrive on onLocalCodexEvent.
  localCodexEnter: () => ipcRenderer.invoke('dsh-local-codex:enter'),
  localCodexExit: () => ipcRenderer.invoke('dsh-local-codex:exit'),
  localCodexCall: (method, params) => ipcRenderer.invoke('dsh-local-codex:call', {method, params}),
  onLocalCodexEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('dsh-local-codex:event', listener);
    return () => ipcRenderer.removeListener('dsh-local-codex:event', listener);
  },
  // Local AgentHost sidecar (claude/grok/hermes/pi/commandcode/acp scopes):
  // the main process owns one sidecar per harness, attached to the same
  // AgentHost the gateway uses; the per-spawn token never reaches the
  // renderer. Every call returns an {ok, value|code, message} envelope;
  // projected GatewayEvents (stamped with the harness) and sidecar-exit
  // notices arrive on onLocalAgentEvent.
  localAgentEnter: (harness) => ipcRenderer.invoke('dsh-local-agent:enter', {harness}),
  localAgentExit: (harness) => ipcRenderer.invoke('dsh-local-agent:exit', {harness}),
  localAgentCall: (harness, method, params) => ipcRenderer.invoke('dsh-local-agent:call', {harness, method, params}),
  onLocalAgentEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('dsh-local-agent:event', listener);
    return () => ipcRenderer.removeListener('dsh-local-agent:event', listener);
  },
});
