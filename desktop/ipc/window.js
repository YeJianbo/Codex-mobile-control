function registerWindowIpc({
  ipcMain, app, isLoadingSender, isChatSender, bootstrap, restartServices, openBackgroundLogs,
  inspectServicesHealth, popupWindowMenu, setOverlay, getWindow, windowStatePayload,
}) {
  ipcMain.on('shell:retry', (event) => { if (isLoadingSender(event)) void bootstrap(); });
  ipcMain.on('shell:restart-services', (event) => { if (isLoadingSender(event)) void restartServices({whenReady: () => { void bootstrap(); }}); });
  ipcMain.on('shell:open-logs', (event) => { if (isLoadingSender(event)) void openBackgroundLogs(); });
  ipcMain.on('shell:quit', (event) => { if (isLoadingSender(event)) app.quit(); });
  ipcMain.handle('shell:health', (event) => {
    if (!isLoadingSender(event)) throw Error('健康检查入口不可用');
    return inspectServicesHealth().catch((error) => ({ok: false, services: {}, error: error.message}));
  });
  // Desktop titlebar (DSH page only): menu ids and coordinates are
  // clamped/revalidated in popupWindowMenu; the overlay theme accepts
  // only a boolean dark flag plus a strict hex background sampled by
  // the titlebar from its own computed style.
  ipcMain.on('window:popup-menu', (event, request) => {
    if (!isChatSender(event)) return;
    popupWindowMenu(request);
  });
  ipcMain.on('window:set-overlay-theme', (event, theme) => {
    if (!isChatSender(event) || !theme || typeof theme.dark !== 'boolean') return;
    const background = typeof theme.background === 'string' && /^#[0-9a-f]{6}$/i.test(theme.background) ? theme.background : null;
    setOverlay(theme.dark, background);
  });
  ipcMain.on('window:toggle-maximize', (event) => {
    const window = getWindow();
    if (!isChatSender(event) || !window || window.isDestroyed()) return;
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  });
  ipcMain.handle('window:get-state', (event) => {
    if (!isChatSender(event)) throw Error('窗口状态入口不可用');
    return windowStatePayload();
  });
}

module.exports = {registerWindowIpc};
