import { SidecarHost, LOCAL_METHODS, resolveSidecarPaths } from './sidecar-host.mjs';

export const LOCAL_AGENT_PROTOCOL = 'desktop-local-agent-stdio-v1';
export const LOCAL_AGENT_METHODS = LOCAL_METHODS;

export class LocalAgentError extends Error {
  constructor(message, code = 'agent-local/unavailable') {
    super(message);
    this.name = 'LocalAgentError';
    this.code = code;
  }
}

export function resolveLocalAgentSidecarPaths(options = {}) {
  return resolveSidecarPaths(options, 'services', options.scriptName ?? 'desktopLocalAgentTransport.js');
}

export class LocalAgentHost extends SidecarHost {
  constructor(options = {}) {
    super({ kind: 'agent', protocol: LOCAL_AGENT_PROTOCOL, Failure: LocalAgentError,
      label: '本机助手', target: '该助手' }, options);
    this.scope = String(options.scope || '');
    this.agents = [...(options.agents ?? [])];
  }

  spawnEnv(token) {
    return {
      CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_AGENT_TOKEN: token,
      CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_AGENT_ALLOW_WRITES: this.allowWrites ? '1' : '0',
      CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_AGENT_SCOPE: this.scope,
      CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_AGENT_AGENTS: this.agents.join(','),
    };
  }

  connectionInfo() {
    return { ...super.connectionInfo(), agents: this.agents };
  }
}
