'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');

const DEFAULT_TIMEOUT = 1200;

/**
 * Resolve the gateway config exactly the way installer/instance.mjs does:
 * installation.json holds dataDirectory, server.json holds port and HTTPS
 * settings. A checkout has no installation.json, so development keeps the
 * historical ~/.codex-mobile-control fallback; an installed tree must not
 * silently probe some other gateway.
 */
function resolveGatewayConfig(installRoot, fallbackDataDirectory = null) {
  const manifestFile = path.join(installRoot, 'installation.json');
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') return {error: {state: 'error', detail: '安装信息无法读取'}};
  }
  const dataDirectory =
    manifest && typeof manifest.dataDirectory === 'string' && manifest.dataDirectory
      ? manifest.dataDirectory
      : fallbackDataDirectory;
  if (!dataDirectory) return {error: {state: 'missing', detail: '安装信息缺少数据目录'}};

  const configFile = path.join(dataDirectory, 'server.json');
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch (error) {
    return {
      error:
        error.code === 'ENOENT'
          ? {state: 'stopped', detail: '未找到网关配置'}
          : {state: 'error', detail: '网关配置无法读取'},
      configFile,
      dataDirectory,
    };
  }

  const port = Number(config && config.port);
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) {
    return {
      error: {state: 'error', detail: '网关配置端口无效'},
      configFile,
      dataDirectory,
    };
  }
  return {config, port, configFile, dataDirectory};
}

/**
 * Probe /health from this process. The old path spawned installer/instance.mjs
 * as a new node.exe on every refresh, so an idle shell created and destroyed a
 * Node process every 20 seconds. HTTPS still verifies the certificate and only
 * adds the configured gateway certificate as a CA; verification is never
 * disabled.
 */
function probeGatewayHealth({installRoot, fallbackDataDirectory = null, timeout = DEFAULT_TIMEOUT} = {}) {
  const resolved = resolveGatewayConfig(installRoot, fallbackDataDirectory);
  if (resolved.error) return Promise.resolve(resolved.error);

  const {config, port} = resolved;
  const secure = Boolean(config.https && config.https.enabled);
  const options = {
    host: '127.0.0.1',
    port,
    path: '/health',
    method: 'GET',
    timeout,
    headers: {Accept: 'application/json'},
  };
  if (typeof config.token === 'string' && config.token) {
    options.headers.Authorization = `Bearer ${config.token}`;
  }
  if (secure) {
    if (typeof config.https.certPath !== 'string' || !config.https.certPath) {
      return Promise.resolve({state: 'error', detail: '网关 HTTPS 配置缺少证书'});
    }
    try {
      options.ca = fs.readFileSync(config.https.certPath);
    } catch {
      return Promise.resolve({state: 'error', detail: '网关证书无法读取'});
    }
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let request;
    try {
      request = (secure ? https : http).request(options, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          body += chunk;
          if (body.length > 65536) {
            request.destroy();
            finish({state: 'unhealthy', detail: '健康检查响应过大'});
          }
        });
        response.on('end', () => {
          let value = null;
          try {
            value = JSON.parse(body);
          } catch {}
          if (!value) return finish({state: 'unhealthy', detail: `HTTP ${response.statusCode} 响应无法解析`});
          if (response.statusCode !== 200 || value.ok !== true) {
            return finish({state: 'unhealthy', detail: `HTTP ${response.statusCode}`});
          }
          // The console and relay identify themselves with `application`; the
          // gateway does not. That keeps a wrong listener distinguishable.
          if (typeof value.application === 'string') {
            return finish({state: 'wrong-service', detail: `端口被 ${value.application} 占用`});
          }
          finish({state: 'healthy', detail: '', version: typeof value.version === 'string' ? value.version : null});
        });
        response.on('error', (error) => finish({state: 'error', detail: error.code || error.message}));
        response.on('aborted', () => finish({state: 'error', detail: '连接中断'}));
      });
    } catch (error) {
      return finish({state: 'error', detail: error.code || error.message});
    }
    request.on('timeout', () => {
      request.destroy();
      finish({state: 'timeout', detail: '健康检查超时'});
    });
    request.on('error', (error) => {
      // ECONNREFUSED means nothing is listening; a held port or a TLS failure
      // stays an error so the UI can tell "stopped" from "broken".
      finish(error.code === 'ECONNREFUSED' ? {state: 'stopped', detail: '未监听'} : {state: 'error', detail: error.code || error.message});
    });
    request.end();
  });
}

/** Coalesce concurrent probes so a timer tick and a manual refresh share one request. */
function createSingleFlight(fn) {
  let inFlight = null;
  return function run(...args) {
    if (inFlight) return inFlight;
    let result;
    try {
      result = fn(...args);
    } catch (error) {
      result = Promise.reject(error);
    }
    inFlight = Promise.resolve(result).finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
}

/**
 * Own the 20s interval and its lifecycle. `isAllowed` covers the window state
 * (visible and not minimized); pause reasons cover minimize/hide/lock/suspend.
 * Resuming after the last reason performs one immediate probe and restarts the
 * interval. Probe calls are single-flight, and stop clears everything.
 */
function createHealthWatch({
  probe,
  intervalMs = 20000,
  isAllowed = () => true,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  onError = () => {},
}) {
  let timer = null;
  let stopped = true;
  let inFlight = null;
  const pauses = new Set();

  function paused() {
    return stopped || pauses.size > 0 || !isAllowed();
  }
  function clearTimer() {
    if (timer === null) return;
    clearIntervalFn(timer);
    timer = null;
  }
  function schedule() {
    if (paused() || timer !== null) return;
    timer = setIntervalFn(() => {
      void tick();
    }, intervalMs);
    timer.unref?.();
  }
  function tick() {
    if (paused()) {
      clearTimer();
      return Promise.resolve(null);
    }
    if (inFlight) return inFlight;
    inFlight = Promise.resolve()
      .then(probe)
      .catch((error) => {
        onError(error);
        return null;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }
  function start() {
    stopped = false;
    schedule();
  }
  function pause(reason = 'paused') {
    pauses.add(String(reason));
    clearTimer();
  }
  function resume(reason = 'paused') {
    pauses.delete(String(reason));
    if (paused()) return Promise.resolve(null);
    schedule();
    return tick();
  }
  function stop() {
    stopped = true;
    pauses.clear();
    clearTimer();
  }
  return {
    start,
    pause,
    resume,
    stop,
    tick,
    isPaused: paused,
  };
}

module.exports = {
  DEFAULT_TIMEOUT,
  resolveGatewayConfig,
  probeGatewayHealth,
  createSingleFlight,
  createHealthWatch,
};
