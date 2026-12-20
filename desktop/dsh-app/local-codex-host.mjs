import { SidecarHost, LOCAL_METHODS, resolveSidecarPaths } from './sidecar-host.mjs';

export const LOCAL_CODEX_PROTOCOL = 'desktop-local-stdio-v1';
export const LOCAL_CODEX_METHODS = LOCAL_METHODS;

export class LocalCodexError extends Error {
  constructor(message, code = 'codex-local/unavailable') {
    super(message);
    this.name = 'LocalCodexError';
    this.code = code;
  }
}

export function resolveLocalCodexSidecarPaths(options = {}) {
  return resolveSidecarPaths(options, 'codex', 'desktopLocalTransport.js');
}

export class LocalCodexHost extends SidecarHost {
  constructor(options = {}) {
    super({ kind: 'codex', protocol: LOCAL_CODEX_PROTOCOL, Failure: LocalCodexError,
      label: '本机 Codex', target: 'Codex' }, options);
  }

  spawnEnv(token) {
    return {
      CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_TOKEN: token,
      CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_ALLOW_WRITES: this.allowWrites ? '1' : '0',
    };
  }
}
