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
