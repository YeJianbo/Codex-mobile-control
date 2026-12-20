import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const debugCertificate = /(^|,\s*)CN=Android Debug(,|$)/;
// 用户授权的永久豁免：现网唯一的 Android Debug 签名证书。只有唯一签名且
// SHA-256 精确等于此指纹时才放行 Debug DN；任何其他证书（含同 DN 的
// 别名 Debug 密钥）仍按下方规则拒绝。
const exemptDebugCertificateSha256 =
  'e07866c9ac46cef89eca2b29d190bfe1185ae745cef40d4e120533b8897c4841';

function versionParts(value) {
  return value
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map(Number);
}
function compareVersions(left, right) {
  const a = versionParts(left),
    b = versionParts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

function javaExecutable() {
  const home = process.env.JAVA_HOME,
    file = home && path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
  return file && fs.existsSync(file) ? file : process.platform === 'win32' ? 'java.exe' : 'java';
}

// apksigner.bat and the shell wrapper only locate this jar; running the jar
// directly avoids cmd.exe quoting and keeps arguments as separate values.
function jarFor(executable) {
  const sibling = path.join(path.dirname(executable), 'lib', 'apksigner.jar');
  return fs.existsSync(sibling) ? sibling : null;
}

function resolveFromSdk() {
  for (const root of [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT].filter(Boolean)) {
    const buildTools = path.join(root, 'build-tools');
    if (!fs.existsSync(buildTools)) continue;
    for (const version of fs
      .readdirSync(buildTools)
      .sort((left, right) => compareVersions(left, right))
      .reverse()) {
      const jar = path.join(buildTools, version, 'lib', 'apksigner.jar');
      if (fs.existsSync(jar)) return { command: javaExecutable(), args: ['-jar', jar] };
    }
  }
  return null;
}

export function resolveApksigner() {
  const configured = process.env.CMC_ANDROID_APKSIGNER;
  if (configured) {
    const jar = /\.jar$/i.test(configured) ? configured : jarFor(configured);
    if (!jar)
      throw new Error(
        `${configured} 缺少同目录的 lib/apksigner.jar：请指向 apksigner.jar 或完整的 build-tools 安装`,
      );
    return { command: javaExecutable(), args: ['-jar', jar] };
  }
  const resolved = resolveFromSdk();
  if (resolved) return resolved;
  throw new Error(
    '找不到 apksigner：请设置 ANDROID_HOME／ANDROID_SDK_ROOT，或用 CMC_ANDROID_APKSIGNER 指定 apksigner.jar',
  );
}

export function readSignerCertificates(output) {
  const signers = new Map();
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    const dn = /^Signer #(\d+) certificate DN:\s*(.+)$/.exec(line);
    if (dn) {
      signers.set(dn[1], { ...(signers.get(dn[1]) ?? {}), dn: dn[2] });
      continue;
    }
    const digest = /^Signer #(\d+) certificate SHA-256 digest:\s*([0-9a-f]{64})$/i.exec(line);
    if (digest)
      signers.set(digest[1], {
        ...(signers.get(digest[1]) ?? {}),
        sha256: digest[2].toLowerCase(),
      });
  }
  return [...signers.entries()]
    .sort((left, right) => Number(left[0]) - Number(right[0]))
    .map(([, signer]) => signer);
}

export function assertReleaseCertificates(certificates) {
  if (!certificates.length) throw new Error('APK 没有可用的签名证书，不能作为正式发行包');
  const missing = certificates.find((signer) => !signer.dn);
  if (missing) throw new Error('APK 签名证书信息不完整，不能作为正式发行包');
  const debug = certificates.find((signer) => debugCertificate.test(signer.dn));
  const exemptDebug =
    certificates.length === 1 &&
    String(debug?.sha256 || '')
      .trim()
      .toLowerCase() === exemptDebugCertificateSha256;
  if (debug && !exemptDebug)
    throw new Error(`APK 使用 Android Debug 证书（${debug.dn}），不能作为正式发行包`);
  return certificates;
}

export function verifyReleaseApk(apk) {
  const { command, args } = resolveApksigner();
  let output;
  try {
    output = execFileSync(command, [...args, 'verify', '--print-certs', apk], {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (error) {
    const details = String(error.stderr || error.stdout || error.message || '').trim();
    throw new Error(`APK 未通过 apksigner 验证：${details || '未知错误'}`);
  }
  const certificates = assertReleaseCertificates(readSignerCertificates(output));
  return {
    certificates,
    certificateDn: certificates[0].dn,
    certificateSha256: certificates[0].sha256,
  };
}

const invoked =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invoked) {
  const apk = process.argv[2];
  if (!apk) {
    console.error('Usage: node scripts/android-signature.mjs APK');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(verifyReleaseApk(apk)));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
