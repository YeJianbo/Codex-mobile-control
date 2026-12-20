import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {appendLogSync, openLogForAppend, rotateLogIfNeeded} from '../src/log-rotation.mjs';
import {GatewayService, portListening} from '../src/gateway.mjs';

const LOCK_CODES = ['EPERM', 'EBUSY', 'EACCES', 'EEXIST', 'ENOTEMPTY'];
const eperm = (op) => Object.assign(new Error(`EPERM: operation not permitted, ${op}`), {code: 'EPERM'});
function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `cmc-log-rotation-${label}-`));
}
function oversize(file, bytes = 6000) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, Buffer.alloc(bytes, 'x'));
}

test('real fs: oversize log rotates past an existing .previous (Windows EPERM repro)', () => {
  // On Windows, renameSync onto a `.previous` file that a reader still
  // holds open throws EPERM, which is exactly how the old bare
  // `fs.renameSync(log, log + '.previous')` in gateway.mjs crashed startup
  // whenever a stale .previous was being read.
  if (process.platform === 'win32') {
    const probeDir = tempDir('probe');
    const probe = path.join(probeDir, 'a.log');
    fs.writeFileSync(probe, 'x'.repeat(128));
    fs.writeFileSync(probe + '.previous', 'stale');
    const readerFd = fs.openSync(probe + '.previous', 'r');
    try {
      assert.throws(
        () => fs.renameSync(probe, probe + '.previous'),
        (error) => LOCK_CODES.includes(error.code),
        'precondition: bare rename onto a reader-held .previous must fail on Windows',
      );
    } finally {
      fs.closeSync(readerFd);
    }
  }
  const dir = tempDir('existing-previous');
  const log = path.join(dir, 'gateway.log');
  oversize(log);
  fs.writeFileSync(log + '.previous', 'stale');
  const result = rotateLogIfNeeded(log, 1024);
  assert.equal(result.rotated, true);
  assert.equal(result.path, log);
  assert.equal(fs.existsSync(result.archive), true);
  assert.equal(fs.statSync(result.archive).size, 6000);
  assert.equal(fs.existsSync(log), false, 'oversize log was archived, a fresh one can be created');
});

test('real fs: a .previous directory falls back to a unique archive, untouched', () => {
  const dir = tempDir('previous-directory');
  const log = path.join(dir, 'gateway.log');
  oversize(log);
  fs.mkdirSync(log + '.previous');
  fs.writeFileSync(path.join(log + '.previous', 'keep.txt'), 'keep');
  assert.throws(() => fs.renameSync(log, log + '.previous'));
  const result = rotateLogIfNeeded(log, 1024);
  assert.equal(result.rotated, true);
  assert.notEqual(result.archive, log + '.previous');
  assert.match(path.basename(result.archive), /^gateway\.log\.\d+\.\d+\.\d+\.previous$/);
  assert.equal(fs.statSync(result.archive).size, 6000);
  assert.equal(fs.readFileSync(path.join(log + '.previous', 'keep.txt'), 'utf8'), 'keep');
});

test('injected EPERM on every rename (source reader-locked): rotation degrades, append/open still work', () => {
  const dir = tempDir('source-locked');
  const log = path.join(dir, 'gateway.log');
  oversize(log);
  const lockedFs = {...fs, renameSync() { throw eperm('rename'); }};
  const rotation = rotateLogIfNeeded(log, 1024, {fsImpl: lockedFs});
  assert.deepEqual(rotation, {path: log, rotated: false, archive: null});
  assert.equal(fs.statSync(log).size, 6000, 'original log untouched');

  const opened = openLogForAppend(log, 1024, {fsImpl: lockedFs});
  try {
    assert.equal(opened.path, log);
    assert.equal(opened.rotated, false);
    fs.writeSync(opened.fd, 'after-lock\n');
  } finally {
    fs.closeSync(opened.fd);
  }
  assert.match(fs.readFileSync(log, 'utf8'), /after-lock\n$/);

  const appendedTo = appendLogSync(log, 'appended-despite-lock\n', 1024, {fsImpl: lockedFs});
  assert.equal(appendedTo, log);
  assert.match(fs.readFileSync(log, 'utf8'), /appended-despite-lock\n$/);
});

test('injected EPERM only for the .previous destination (destination reader-locked): unique archive + pruning', () => {
  const dir = tempDir('dest-locked');
  const log = path.join(dir, 'gateway.log');
  oversize(log);
  for (let i = 0; i < 5; i++) {
    const name = `gateway.log.${1000 + i}.999.${i}.previous`;
    const file = path.join(dir, name);
    fs.writeFileSync(file, `old-${i}`);
    const when = new Date(Date.now() - (10 - i) * 60000);
    fs.utimesSync(file, when, when);
  }
  fs.writeFileSync(log + '.previous', 'locked-stale');
  const destLockedFs = {
    ...fs,
    rmSync(target, ...rest) {
      if (target === log + '.previous') throw eperm('rm');
      return fs.rmSync(target, ...rest);
    },
    renameSync(source, dest) {
      if (dest === log + '.previous') throw eperm('rename');
      return fs.renameSync(source, dest);
    },
  };
  const result = rotateLogIfNeeded(log, 1024, {fsImpl: destLockedFs});
  assert.equal(result.rotated, true);
  assert.match(path.basename(result.archive), /^gateway\.log\.\d+\.\d+\.\d+\.previous$/);
  assert.equal(fs.statSync(result.archive).size, 6000);
  const archives = fs.readdirSync(dir).filter(name => name.startsWith('gateway.log.') && name.endsWith('.previous'));
  // .previous (locked, undeletable-by-rename) + newest unique archives, pruned to the cap.
  assert.ok(archives.length <= 4, `archives pruned to cap, got ${archives.length}: ${archives.join(', ')}`);
  assert.ok(archives.includes(path.basename(result.archive)), 'fresh archive kept');
});

test('openLogForAppend falls back to a unique file when the original cannot be opened (EPERM)', () => {
  const dir = tempDir('open-fallback');
  const log = path.join(dir, 'gateway.log');
  fs.writeFileSync(log, 'seed\n');
  const openLockedFs = {
    ...fs,
    openSync(...args) {
      if (args[0] === log) throw eperm('open');
      return fs.openSync(...args);
    },
  };
  const opened = openLogForAppend(log, 1024 * 1024, {fsImpl: openLockedFs});
  try {
    assert.notEqual(opened.path, log);
    assert.match(path.basename(opened.path), /^gateway\.\d+\.\d+\.\d+\.log$/);
    fs.writeSync(opened.fd, 'fallback-line\n');
  } finally {
    fs.closeSync(opened.fd);
  }
  assert.equal(fs.readFileSync(opened.path, 'utf8'), 'fallback-line\n');
  assert.equal(fs.readFileSync(log, 'utf8'), 'seed\n');
});

test('appendLogSync rotates an oversize file and writes to the fresh log', () => {
  const dir = tempDir('append-rotate');
  const log = path.join(dir, 'supervisor.log');
  oversize(log);
  const used = appendLogSync(log, 'fresh-line\n', 1024);
  assert.equal(used, log);
  assert.equal(fs.readFileSync(log, 'utf8'), 'fresh-line\n');
  assert.equal(fs.statSync(log + '.previous').size, 6000);
});

function fakeGatewayEntry() {
  return [
    "import fs from 'node:fs';",
    "import http from 'node:http';",
    "import path from 'node:path';",
    "const configFile = path.join(process.env.CODEX_MOBILE_CONTROL_HOME, 'server.json');",
    "const port = JSON.parse(fs.readFileSync(configFile, 'utf8')).port;",
    "const server = http.createServer((req, res) => {",
    "  res.setHeader('content-type', 'application/json');",
    "  if (req.url === '/health') res.end(JSON.stringify({ok: true, capabilities: ['pairing', 'websocket-heartbeat'], protocolVersion: 1}));",
    "  else { res.statusCode = 404; res.end('{}'); }",
    "});",
    "server.listen(port, '127.0.0.1');",
    "setTimeout(() => process.exit(0), 4000);",
    '',
  ].join('\n');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const {port} = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitPortFree(port, timeoutMs = 7000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!await portListening(port).catch(() => true)) return;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

const srcDir = path.dirname(fileURLToPath(import.meta.url)) + path.sep + '..' + path.sep + 'src';
const launcherShipped = path.resolve(srcDir, '../gateway/dist/services/hidden-console-launcher.exe');
const launcherFallback = path.resolve(srcDir, '../../../server/dist/services/hidden-console-launcher.exe');
const launcherMissing = process.platform === 'win32' && !fs.existsSync(launcherShipped) && !fs.existsSync(launcherFallback);

test('GatewayService.launch succeeds when gateway.log is oversize and a stale .previous exists (Windows EPERM repro)', {skip: launcherMissing}, async () => {
  const dir = tempDir('gateway-service');
  const gatewayRoot = path.join(dir, 'gateway-root');
  fs.mkdirSync(path.join(gatewayRoot, 'dist'), {recursive: true});
  fs.writeFileSync(path.join(gatewayRoot, 'dist', 'index.js'), fakeGatewayEntry());
  const mobileHome = path.join(dir, 'mobile-home');
  fs.mkdirSync(mobileHome, {recursive: true});
  const port = await freePort();
  const configFile = path.join(mobileHome, 'server.json');
  fs.writeFileSync(configFile, JSON.stringify({token: 'test-token', port}));
  const logDir = path.join(dir, 'console-logs');
  fs.mkdirSync(logDir, {recursive: true});
  const log = path.join(logDir, 'gateway.log');
  fs.writeFileSync(log, Buffer.alloc(5_300_000, 'x'));
  fs.writeFileSync(log + '.previous', 'stale-previous');
  // Hold a read handle on the stale .previous like a concurrent log reader.
  const readerFd = fs.openSync(log + '.previous', 'r');
  const service = new GatewayService({root: gatewayRoot, codexHome: dir, configFile, logDir});
  try {
    const result = await service.launch();
    assert.equal(result.running, true);
    assert.equal(result.reused, false);
    assert.ok(Number.isInteger(result.pid) && result.pid > 0, `launch returned a valid pid, got ${result.pid}`);
    assert.equal(result.pid, service.startedPid);
    const archives = fs.readdirSync(logDir)
      .filter(name => name.startsWith('gateway.log') && name !== 'gateway.log')
      .map(name => ({name, size: fs.statSync(path.join(logDir, name)).size}));
    assert.ok(
      archives.some(archive => archive.size >= 5_300_000),
      `oversize log archived aside, got ${JSON.stringify(archives)}`,
    );
  } finally {
    try { fs.closeSync(readerFd); } catch {}
    if (service.startedPid) {
      try { process.kill(service.startedPid); } catch {}
    }
    await waitPortFree(port);
  }
});

test('GatewayService.launch succeeds when gateway.log and its .previous archive are both reader-locked', {skip: launcherMissing}, async () => {
  // Both the oversize current log and the stale archive are held open by a
  // reader (Windows EPERM on rename/delete): rotation cannot move either
  // file, so launch must degrade to appending/fallback — never throw.
  const dir = tempDir('gateway-service-both-locked');
  const gatewayRoot = path.join(dir, 'gateway-root');
  fs.mkdirSync(path.join(gatewayRoot, 'dist'), {recursive: true});
  fs.writeFileSync(path.join(gatewayRoot, 'dist', 'index.js'), fakeGatewayEntry());
  const mobileHome = path.join(dir, 'mobile-home');
  fs.mkdirSync(mobileHome, {recursive: true});
  const port = await freePort();
  const configFile = path.join(mobileHome, 'server.json');
  fs.writeFileSync(configFile, JSON.stringify({token: 'test-token', port}));
  const logDir = path.join(dir, 'console-logs');
  fs.mkdirSync(logDir, {recursive: true});
  const log = path.join(logDir, 'gateway.log');
  fs.writeFileSync(log, Buffer.alloc(5_300_000, 'x'));
  fs.writeFileSync(log + '.previous', 'stale-previous');
  const readerFdLog = fs.openSync(log, 'r');
  const readerFdPrev = fs.openSync(log + '.previous', 'r');
  const service = new GatewayService({root: gatewayRoot, codexHome: dir, configFile, logDir});
  try {
    const result = await service.launch();
    assert.equal(result.running, true);
    assert.equal(result.reused, false);
    assert.ok(Number.isInteger(result.pid) && result.pid > 0, `launch returned a valid pid, got ${result.pid}`);
    assert.equal(result.pid, service.startedPid);
  } finally {
    try { fs.closeSync(readerFdLog); } catch {}
    try { fs.closeSync(readerFdPrev); } catch {}
    if (service.startedPid) {
      try { process.kill(service.startedPid); } catch {}
    }
    await waitPortFree(port);
  }
});
