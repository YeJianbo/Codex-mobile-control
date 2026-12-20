// Builds the Windows Rust helper binaries (components/huddle-reader and
// components/cmc-core) and copies their .exe files to dist/services/.
// The subagent engine also runs on non-Windows gateways.
//
// Usage: node scripts/build-huddle-reader.mjs [huddle-reader|cmc-core]
//   - no argument (or "all"): build every target below (npm run build uses
//     this default, so both exes land in dist/services/);
//   - a target name: build that target (npm run build:huddle-reader and
//     npm run build:cmc-core pass the name explicitly); cmc-core is always
//     added, so every distribution target ships the cmc-subagents worker.
//
// All targets share the one toolchain resolution below (paths are derived
// from RUSTUP_HOME / the user profile at runtime; nothing user-specific is
// hardcoded, and the parent environment is never mutated — child env only):
// - Normal MSVC environment (vcvars loaded, SDK libs on LIB): plain cargo.
// - Otherwise, if a rustup GNU toolchain is installed, use its bundled
//   rust-lld with link-self-contained (the verified chain for this host,
//   where MSVC linking lacks Windows SDK libs).
// - No Rust toolchain at all: fail with a diagnostic naming the missing
//   worker; a distribution without cmc-subagents is never produced silently.
// - Toolchain present but compilation (or a missing manifest/.exe) fails:
//   the error propagates (never swallowed).
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {stdioCatalog} from './mcp-stdio-catalog.mjs';

const windows = process.platform === 'win32';
const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootDir = path.resolve(serverDir, '..');

// Every path derives from the repo layout relative to this script; each
// target keeps its crate under components/ and its cargo --target-dir under
// .tmp/ so the two builds never share a target directory.
const TARGETS = {
  'cmc-gateway': {
    manifest: path.join(rootDir, 'components', 'cmc-gateway', 'Cargo.toml'),
    targetDir: path.join(rootDir, 'components', 'cmc-gateway', 'target'),
    binName: windows ? 'cmc-gateway.exe' : 'cmc-gateway',
  },
  'huddle-reader': {
    manifest: path.join(rootDir, 'components', 'huddle-reader', 'Cargo.toml'),
    targetDir: path.join(rootDir, '.tmp', 'huddle-gateway-verify'),
    binName: 'huddle-reader.exe',
  },
  'cmc-core': {
    manifest: path.join(rootDir, 'components', 'cmc-core', 'Cargo.toml'),
    targetDir: path.join(rootDir, '.tmp', 'cmc-core-target'),
    binName: 'cmc-core.exe',
  },
};

const requested = process.argv[2];
let targetNames;
if (requested === undefined || requested === 'all') targetNames = Object.keys(TARGETS);
else if (Object.hasOwn(TARGETS, requested)) targetNames = [requested];
else {
  console.error(`rust helpers: unknown target '${requested}' (expected: ${[...Object.keys(TARGETS), 'all'].join(' | ')})`);
  process.exit(2);
}
// The subagent worker (cmc-subagents, built by cmc-core) is mandatory in
// every distribution: a single-target build must not leave a worker-less
// dist/services behind, so cmc-core joins any selection that omits it.
if (!targetNames.includes('cmc-core')) targetNames.push('cmc-core');
const workerName = windows ? 'cmc-subagents.exe' : 'cmc-subagents';

const destDir = path.join(serverDir, 'dist', 'services');
const cargoExe = windows ? 'cargo.exe' : 'cargo';

function probe(cmd, args = ['--version']) {
  const r = spawnSync(cmd, args, {encoding: 'utf8', windowsHide: true});
  return !r.error && r.status === 0;
}

function msvcEnvReady() {
  const libs = (process.env.LIB || '').split(';').map(s => s.trim()).filter(Boolean);
  return libs.some(d => fs.existsSync(path.join(d, 'kernel32.lib')));
}

function findGnuToolchain() {
  const rustupHome = process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup');
  const toolchainsDir = path.join(rustupHome, 'toolchains');
  let entries = [];
  try { entries = fs.readdirSync(toolchainsDir, {withFileTypes: true}).filter(e => e.isDirectory()).map(e => e.name); } catch { return null; }
  const sorted = [...entries].sort();
  const name = sorted.find(n => n === 'stable-x86_64-pc-windows-gnu') || sorted.find(n => n.endsWith('-windows-gnu'));
  if (!name) return null;
  const dir = path.join(toolchainsDir, name);
  const triple = name.startsWith('stable-') ? name.slice('stable-'.length) : name;
  const cargo = path.join(dir, 'bin', 'cargo.exe');
  const rustc = path.join(dir, 'bin', 'rustc.exe');
  const lld = path.join(dir, 'lib', 'rustlib', triple, 'bin', 'rust-lld.exe');
  if (!fs.existsSync(cargo) || !fs.existsSync(lld)) return null;
  return {dir, triple, cargo, rustc: fs.existsSync(rustc) ? rustc : null, lld, bin: path.join(dir, 'bin'), libBin: path.join(dir, 'lib', 'rustlib', triple, 'bin')};
}

// One toolchain decision for every selected target: {cargoPath, env} or null
// when no Rust toolchain exists at all (the caller then exits 1: the worker
// is mandatory, so a toolchain-less build must not skip silently).
function resolveToolchain() {
  const gnu = windows && findGnuToolchain();
  const cargoOnPath = probe(cargoExe);
  if (!gnu && !cargoOnPath) return null;
  const env = {...process.env};
  let cargoPath = cargoExe;
  if (msvcEnvReady() && cargoOnPath) {
    console.log('rust helpers: MSVC environment detected, building with cargo');
  } else if (gnu) {
    console.log(`rust helpers: building with GNU toolchain ${path.basename(gnu.dir)} (bundled rust-lld)`);
    cargoPath = gnu.cargo;
    env.PATH = [gnu.bin, gnu.libBin, env.PATH || env.Path || ''].filter(Boolean).join(';');
    env.Path = env.PATH;
    if (gnu.rustc) env.RUSTC = gnu.rustc;
    env.CFLAGS_x86_64_pc_windows_gnu ??= '-D_WIN32_WINNT=0x0601 -DWINVER=0x0601';
    // Encoded form keeps paths with spaces intact as single rustc args.
    const tokens = [...(env.RUSTFLAGS || '').split(/\s+/).filter(Boolean), '-C', 'link-self-contained=yes', '-C', `linker=${gnu.lld}`, '-C', 'linker-flavor=ld.lld'];
    env.CARGO_ENCODED_RUSTFLAGS = tokens.join('\x1f');
    delete env.RUSTFLAGS;
  } else {
    console.log('rust helpers: building with cargo from PATH');
  }
  return {cargoPath, env};
}


// The event loop calls this no-import Rust module directly. Prefer rustup's
// prebuilt target. An offline Windows box can also use the matching rust-src
// shipped with another installed toolchain, without modifying that toolchain.
function buildGatewayPolicy(toolchain) {
  const target = 'wasm32-unknown-unknown';
  const toolchains = path.join(process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup'), 'toolchains');
  const candidates = new Set([toolchain.env.RUSTC, process.env.RUSTC, windows ? 'rustc.exe' : 'rustc']);
  if (fs.existsSync(toolchains)) {
    for (const dir of fs.readdirSync(toolchains)) candidates.add(path.join(toolchains, dir, 'bin', windows ? 'rustc.exe' : 'rustc'));
  }
  let selected, source;
  for (const rustc of candidates) {
    if (!rustc) continue;
    const probe = spawnSync(rustc, ['--print', 'sysroot'], {encoding:'utf8', windowsHide:true});
    if (probe.status !== 0) continue;
    const libs = path.join(probe.stdout.trim(), 'lib', 'rustlib');
    if (fs.existsSync(path.join(libs, target, 'lib'))) { selected = rustc; break; }
    const library = path.join(libs, 'src', 'rust', 'library');
    if (fs.existsSync(path.join(library, 'compiler-builtins/compiler-builtins/src/lib.rs'))) source ??= {rustc, library};
  }
  const rustc = selected || source?.rustc;
  if (!rustc) throw Error('Gateway policy requires rustup target add wasm32-unknown-unknown');
  const run = (args,env=process.env) => {
    const r = spawnSync(rustc, ['--target', target, '-Cpanic=abort', ...args], {stdio:'inherit', windowsHide:true, env});
    if (r.error) throw r.error;
    if (r.status !== 0) process.exit(r.status ?? 1);
  };
  let sysroot = [];
  if (!selected) {
    const {library} = source;
    const version = spawnSync(rustc, ['-V'], {encoding:'utf8', windowsHide:true}).stdout.trim().replace(/[^\w.-]/g,'_');
    const root = path.join(rootDir, '.tmp', 'gateway-wasm', version);
    const out = path.join(root, 'lib/rustlib', target, 'lib');
    fs.mkdirSync(out, {recursive:true});
    for (const [name,entry,flags] of [
      ['core','core/src/lib.rs',[]],
      ['compiler_builtins','compiler-builtins/compiler-builtins/src/lib.rs',['--sysroot',root,'--cfg','feature="compiler-builtins"','--cfg','feature="mem"']],
    ]) {
      const file = path.join(out, 'lib'+name+'.rlib');
      if (!fs.existsSync(file)) {
        // Only compiler-supplied standard library sources need internal features.
        const tmp = file+'.'+process.pid;
        run(['--crate-type','rlib','--edition=2024','--crate-name',name,'-Copt-level=z',...flags,path.join(library, entry),'-o',tmp], {...process.env,RUSTC_BOOTSTRAP:name});
        fs.renameSync(tmp,file);
      }
    }
    sysroot = ['--sysroot',root];
  }
  fs.mkdirSync(destDir,{recursive:true});
  run([...sysroot,'--crate-type','cdylib','--crate-name','gateway_policy','--edition=2021','-Copt-level=s','-Cstrip=symbols',
    path.join(rootDir,'components/cmc-gateway/src/policy/mod.rs'),'-o',path.join(destDir,'gateway-policy.wasm')]);
}

function buildTarget(name, toolchain) {
  const target = TARGETS[name];
  if (!fs.existsSync(target.manifest)) {
    console.error(`${name}: manifest not found: ${target.manifest}`);
    process.exit(1);
  }
  const buildArgs = ['build', '--locked', '--release', '--manifest-path', target.manifest, '--target-dir', target.targetDir];
  const r = spawnSync(toolchain.cargoPath, buildArgs, {cwd: rootDir, env: toolchain.env, stdio: 'inherit', windowsHide: true});
  if (r.error) {
    console.error(`${name}: failed to run ${toolchain.cargoPath}: ${r.error.message}`);
    process.exit(1);
  }
  if (r.status !== 0) process.exit(r.status ?? 1);
  const binaries = windows || name === 'cmc-gateway' ? [target.binName] : [];
  if (name === 'cmc-gateway') binaries.push(windows ? 'cmc-read.exe' : 'cmc-read', windows ? 'cmc-write.exe' : 'cmc-write', windows ? 'cmc-mcp-stdio.exe' : 'cmc-mcp-stdio');
  if (name === 'cmc-core') binaries.push(windows ? 'cmc-subagents.exe' : 'cmc-subagents');
  for (const binary of binaries) copyBinary(target, binary, name);
  if (name === 'cmc-gateway') {
    const script = path.join(serverDir, 'scripts', 'cross-harness-mcp.mjs');
    fs.writeFileSync(path.join(destDir, 'mcp-catalog.json'), JSON.stringify(stdioCatalog(script)));
    fs.writeFileSync(path.join(destDir, 'mcp-agy-catalog.json'), JSON.stringify(stdioCatalog(script, '--agy-plugin')));
  }
}

function copyBinary(target, binary, name) {
  const srcExe = path.join(target.targetDir, 'release', binary);
  if (!fs.existsSync(srcExe)) {
    console.error(`${name}: build reported success but ${srcExe} is missing`);
    process.exit(1);
  }
  // Older resident hosts still have the v1 Windows image mapped during upgrade.
  const destExe = path.join(destDir, binary === 'cmc-write.exe' ? 'cmc-write-v2.exe' : binary);
  fs.mkdirSync(destDir, {recursive: true});
  fs.copyFileSync(srcExe, destExe);
  console.log(`${name}: copied ${srcExe} -> ${destExe}`);
}

const toolchain = resolveToolchain();
if (!toolchain) {
  console.error(`rust helpers: Rust toolchain not found; required worker ${workerName} (cmc-core) cannot be built — refusing to produce a distribution without it (install a Rust toolchain and rebuild)`);
  process.exit(1);
}
if (targetNames.includes('cmc-gateway')) buildGatewayPolicy(toolchain);
for (const name of targetNames) if (windows || name !== 'huddle-reader') buildTarget(name, toolchain);
const workerDest = path.join(destDir, workerName);
if (!fs.existsSync(workerDest)) {
  console.error(`rust helpers: worker missing after build: ${workerDest} not found; refusing to produce a distribution without ${workerName}`);
  process.exit(1);
}
