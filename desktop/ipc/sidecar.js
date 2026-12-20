const methods = Object.freeze([
  'status', 'list', 'projects', 'models', 'open', 'history',
  'create', 'send', 'cancel', 'subscribe', 'unsubscribe', 'respond',
]);

function registerSidecarIpc({ipcMain, isChatSender, nativeEnvelope, agents, codex, agent}) {
  for (const [kind, {getHost, exit, label}] of Object.entries({codex, agent})) {
    const reject = (reason, message) => ({ok: false, code: `${kind}-local/${reason}`, message});
    for (const action of ['enter', 'exit', 'call']) {
      ipcMain.handle(`dsh-local-${kind}:${action}`, (event, payload) => {
        if (!isChatSender(event)) return reject('forbidden', label + '入口不可用');
        const {harness, method, params} = payload ?? {};
        if (kind === 'agent' && !agents.has(harness)) return reject('unsupported-agent', label + '不支持的助手：' + String(harness || ''));
        if (action === 'exit') return nativeEnvelope(async () => { await exit(harness); return {}; });
        if (action === 'enter') return nativeEnvelope(async () => (await getHost(harness)).enter());
        if (!methods.includes(method)) return reject('unknown-method', label + '不支持的方法：' + String(method || ''));
        const input = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
        if (JSON.stringify(input).length > 1024 * 1024) return reject('invalid-argument', label + '请求过大');
        return nativeEnvelope(async () => (await getHost(harness)).call(method, input));
      });
    }
  }
}

function registerNativeIpc({ipcMain, isChatSender, nativeEnvelope, getNativeDshHost, nativeExitQuietly, currentHost}) {
  ipcMain.handle('dsh-native:enter', (event) => {
    if (!isChatSender(event)) return {ok: false, code: 'native-dsh/forbidden', message: '原生 DSH 入口不可用'};
    return nativeEnvelope(async () => (await getNativeDshHost()).enter());
  });
  ipcMain.handle('dsh-native:exit', (event) => {
    if (!isChatSender(event)) return {ok: false, code: 'native-dsh/forbidden', message: '原生 DSH 入口不可用'};
    return nativeEnvelope(async () => { await nativeExitQuietly(); return {}; });
  });
  ipcMain.handle('dsh-native:call', (event, {op, payload} = {}) => {
    if (!isChatSender(event)) return {ok: false, code: 'native-dsh/forbidden', message: '原生 DSH 入口不可用'};
    const input = payload && typeof payload === 'object' ? payload : {};
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
    const needSession = () => { if (!sessionId) throw Error('会话编号缺失'); return sessionId; };
    return nativeEnvelope(async () => {
      const host = await getNativeDshHost();
      switch (op) {
        case 'sessions': return host.refreshSessions();
        case 'page': return host.page(needSession(), input);
        case 'create': return host.create(input.cwd);
        case 'models': return host.models();
        case 'selectModel': return host.selectModel(needSession(), input);
        case 'prompt': return host.prompt(needSession(), input.text, {mode: input.mode, requestId: input.requestId, content: input.content});
        case 'cancel': return host.cancel(needSession());
        case 'control': return host.control(needSession(), input);
        case 'setPermission': return host.setPermission(needSession(), input.permission);
        case 'projections': return host.projections(needSession());
        case 'approvalAnswer': return host.approvalAnswer(input.requestId, input.decision);
        case 'questionAnswer': return host.questionAnswer(input.requestId, input.answers);
        case 'settingsDescribe': return host.settingsDescribe();
        case 'settingsMutate': return host.settingsMutate(input);
        case 'settingsUpdate': return host.settingsUpdate(input);
        case 'settingsOpenDocument': return host.settingsOpenDocument();
        default: throw Error(`原生 DSH 不支持的操作：${String(op || '')}`);
      }
    });
  });
  ipcMain.handle('dsh-native:follow-open', (event, {followId, sessionId} = {}) => {
    if (!isChatSender(event)) return {ok: false, code: 'native-dsh/forbidden', message: '原生 DSH 入口不可用'};
    return nativeEnvelope(async () => (await getNativeDshHost()).followOpen(followId, sessionId));
  });
  ipcMain.on('dsh-native:follow-close', (event, {followId} = {}) => {
    if (!isChatSender(event) || typeof followId !== 'string') return;
    currentHost()?.followClose(followId);
  });
}

module.exports = {methods, registerSidecarIpc, registerNativeIpc};
