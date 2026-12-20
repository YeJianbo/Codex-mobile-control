import fs from 'node:fs';
import path from 'node:path';

// A half-copied deployment fails only when Node resolves an import, which turns a
// routine upgrade into a dead gateway. Walk every relative import under the given
// roots before the service is restarted so a partial copy is caught up front.
const targets = process.argv.slice(2).map(target => path.resolve(target));
if (!targets.length) {
  console.error('用法：node verify-module-closure.mjs <目录或文件> [...]');
  process.exit(2);
}

const importPattern = /(?:from\s*|import\s*\(\s*)['"](\.[^'"]+)['"]/g;
const urlPattern = /\bnew\s+URL\(\s*(['"])(\.\.?\/[^'"]+)\1\s*,\s*import\.meta\.url\s*\)/g;
const missing = [];
let scanned = 0;

function walk(directory) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(full);
    // Test files run only under a test runner, never by the service; residue
    // from older deploys must not fail the runtime closure check.
    else if (/\.(?:m?js|cjs)$/.test(entry.name) && !/(?:^|[.-])test\.m?js$/.test(entry.name)) inspect(full);
  }
}

function isOptionalUrlReference(source, match) {
  // launcher probes a deployed bundle before falling back; an fs.access/stat
  // guard on the derived local proves the missing path is a supported case.
  const lineStart = source.lastIndexOf('\n', match.index) + 1;
  const prefix = source.slice(lineStart, match.index);
  const assigned = prefix.match(/([A-Za-z_$][\w$]*)\s*=\s*[^=]*$/);
  if (assigned) {
    const name = assigned[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tail = source.slice(match.index, Math.min(source.length, match.index + 400));
    if (new RegExp(`(?:fs\\.)?(?:promises\\.)?(?:access|stat|existsSync?)\\([^)]*\\b${name}\\b`).test(tail)) return true;
  }
  return false;
}

function inspect(file) {
  scanned++;
  const source = fs.readFileSync(file, 'utf8');
  for (const match of source.matchAll(importPattern)) {
    const target = path.resolve(path.dirname(file), match[1]);
    if (fs.existsSync(target)) continue;
    missing.push({ file, specifier: match[1] });
  }
  for (const match of source.matchAll(urlPattern)) {
    const specifier = match[2].replace(/[?#].*$/, '');
    const target = path.resolve(path.dirname(file), specifier);
    if (fs.existsSync(target)) continue;
    if (isOptionalUrlReference(source, match)) continue;
    missing.push({ file, specifier: match[2] });
  }
}

for (const target of targets) {
  if (!fs.existsSync(target)) {
    console.error(`模块目录不存在：${target}`);
    process.exit(2);
  }
  // A file target is inspected on its own: the deploy verifies exactly the
  // runtime-relevant script files it copied, ignoring historical residue.
  if (fs.statSync(target).isFile()) inspect(target);
  else walk(target);
}

if (missing.length) {
  console.error(`模块引用不闭合：${missing.length} 处缺失（已扫描 ${scanned} 个文件）`);
  for (const entry of missing.slice(0, 40)) {
    console.error(`  ${path.relative(process.cwd(), entry.file)} -> ${entry.specifier}`);
  }
  if (missing.length > 40) console.error(`  …还有 ${missing.length - 40} 处`);
  process.exit(1);
}

console.log(`模块引用闭合：${scanned} 个文件`);
