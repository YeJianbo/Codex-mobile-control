const fs = require('node:fs');
const path = require('node:path');

function registerSettingsIpc({ipcMain, app, isChatSender, getServer}) {
  // Durable welcome-notice acknowledgement only: one string field in a
  // per-install JSON file, readable/writable solely by the DSH sender.
  const uiNoticeFile = () => path.join(app.getPath('userData'), 'ui-settings-general.json');
  ipcMain.handle('ui-notice:get', (event) => {
    if (!isChatSender(event)) throw Error('设置确认入口不可用');
    try {
      const value = JSON.parse(fs.readFileSync(uiNoticeFile(), 'utf8'));
      return value && typeof value === 'object' && typeof value.welcomeNoticeVersion === 'string' ? {welcomeNoticeVersion: value.welcomeNoticeVersion} : {};
    } catch { return {}; }
  });
  ipcMain.handle('ui-notice:set', (event, {value} = {}) => {
    if (!isChatSender(event)) throw Error('设置确认入口不可用');
    if (typeof value !== 'string' || !value || value.length > 64) return false;
    try { fs.writeFileSync(uiNoticeFile(), JSON.stringify({welcomeNoticeVersion: value})); return true; }
    catch { return false; }
  });
  // Durable settings document + client-plugin inventory (设置同步): one
  // per-install JSON file holding served-namespace user values, the
  // disabled-plugin registration-id list, and localStorage entries the
  // renderer mirrors across preview-port changes. Validation stays
  // shallow here (sender + size + shape); field-level validation is the
  // renderer's settings spec. Plugin inventory reads the running
  // preview server's scan (registration ids); toggling persists the
  // disabled set and re-scans, reporting applied only when the boot
  // graph actually changed (otherwise the renderer answers
  // restart-required, never a fake applied).
  const dshSettingsFile = () => path.join(app.getPath('userData'), 'dsh-settings.json');
  const readDshSettings = () => {
    try {
      const doc = JSON.parse(fs.readFileSync(dshSettingsFile(), 'utf8'));
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
      return {
        namespaces: doc.namespaces && typeof doc.namespaces === 'object' && !Array.isArray(doc.namespaces) ? doc.namespaces : {},
        disabledPlugins: Array.isArray(doc.disabledPlugins) ? doc.disabledPlugins.filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 214) : [],
        localStorage: doc.localStorage && typeof doc.localStorage === 'object' && !Array.isArray(doc.localStorage) ? doc.localStorage : {},
      };
    } catch { return null; }
  };
  const writeDshSettings = (doc) => {
    const target = dshSettingsFile();
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc));
    fs.renameSync(tmp, target);
    return true;
  };
  // Single serialized write queue for dsh-settings.json. Every writer
  // (renderer settings:set, plugin toggle) re-reads the file inside its
  // turn and merges, so neither side can land a stale whole-doc snapshot
  // over the other's fresher disabledPlugins/namespaces.
  let dshSettingsWriteTail = Promise.resolve();
  const enqueueDshSettingsWrite = (task) => {
    const run = dshSettingsWriteTail.then(task, task);
    dshSettingsWriteTail = run.catch(() => {});
    return run;
  };
  ipcMain.handle('dsh-settings:get', (event) => {
    if (!isChatSender(event)) throw Error('设置存储不可用');
    return readDshSettings() ?? {namespaces: {}, disabledPlugins: [], localStorage: {}};
  });
  ipcMain.handle('dsh-settings:set', (event, {doc} = {}) => {
    if (!isChatSender(event)) throw Error('设置存储不可用');
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
    let serialized;
    try { serialized = JSON.stringify(doc); } catch { return false; }
    if (!serialized || serialized.length > 256 * 1024) return false;
    const payload = JSON.parse(serialized);
    // Merge inside the write queue: namespaces/localStorage come from
    // the renderer doc, disabledPlugins always from the file as it
    // stands now — a renderer snapshot taken before a plugin toggle
    // must never revert that toggle.
    return enqueueDshSettingsWrite(() => {
      try {
        const current = readDshSettings();
        const plain = (value) => value && typeof value === 'object' && !Array.isArray(value);
        return writeDshSettings({
          namespaces: plain(payload.namespaces) ? payload.namespaces : current?.namespaces ?? {},
          disabledPlugins: current?.disabledPlugins ?? [],
          localStorage: plain(payload.localStorage) ? payload.localStorage : current?.localStorage ?? {},
        });
      } catch { return false; }
    });
  });
  ipcMain.handle('dsh-settings:plugin-inventory', (event) => {
    if (!isChatSender(event)) throw Error('插件清单不可用');
    const doc = readDshSettings();
    const dshServer = getServer();
    const packages = [...(dshServer?.packages ?? [])];
    // A disabled disableable-builtin leaves the loaded graph but must stay
    // listed here so plugin management can re-enable it. This only extends
    // the management view: dshServer.packages (the loaded truth used for
    // toggle `applied` detection) is unchanged.
    for (const id of dshServer?.disableableBuiltinIds ?? []) {
      if ((doc?.disabledPlugins ?? []).includes(id) && !packages.includes(id)) packages.push(id);
    }
    return {
      packages,
      warnings: dshServer?.pluginWarnings ?? [],
      disabledPlugins: doc?.disabledPlugins ?? [],
    };
  });
  ipcMain.handle('dsh-settings:plugin-set-enabled', (event, {id, enabled} = {}) => {
    if (!isChatSender(event)) throw Error('插件启停不可用');
    if (typeof id !== 'string' || !id || id.length > 214 || typeof enabled !== 'boolean') return {ok: false};
    // Inside the same write queue as settings:set, re-reading the file
    // at turn time: a renderer save landing just before this toggle
    // keeps its namespaces, and this toggle keeps its disabledPlugins.
    return enqueueDshSettingsWrite(() => {
      const doc = readDshSettings() ?? {namespaces: {}, disabledPlugins: [], localStorage: {}};
      const dshServer = getServer();
      const known = new Set([...(dshServer?.packages ?? []), ...doc.disabledPlugins]);
      if (!known.has(id)) return {ok: false};
      const disabled = new Set(doc.disabledPlugins);
      if (enabled) disabled.delete(id); else disabled.add(id);
      doc.disabledPlugins = [...disabled];
      try { writeDshSettings(doc); }
      catch { return {ok: false}; }
      let applied = false;
      try {
        if (dshServer && typeof dshServer.refresh === 'function') {
          const before = (dshServer.packages ?? []).join('\n');
          // Servers whose refresh accepts disabled names re-scan without
          // the disabled set; older closures ignore the argument and
          // rebuild the same graph, leaving applied false.
          if (dshServer.refresh.length > 0) dshServer.refresh({disabledNames: [...disabled]});
          else dshServer.refresh();
          applied = (dshServer.packages ?? []).join('\n') !== before;
        }
      } catch { applied = false; }
      return {ok: true, applied};
    });
  });
}

module.exports = {registerSettingsIpc};
