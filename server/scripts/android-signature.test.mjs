import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  assertReleaseCertificates,
  resolveApksigner,
  verifyReleaseApk,
} from './android-signature.mjs';

// Generate both certificate identities so a clean checkout needs no shipped APK.
const releaseDn = 'CN=CMC Fixture Release, O=Test';
const debugDn = 'CN=Android Debug, O=Android, C=US';
// 与 android-signature.mjs 豁免常量一致的现网 Debug 证书指纹（回归须精确匹配）。
const exemptDebugSha256 = 'e07866c9ac46cef89eca2b29d190bfe1185ae745cef40d4e120533b8897c4841';
const otherSha256 = 'a'.repeat(64);

function toolchain() {
  const { command, args } = resolveApksigner(),
    jar = args.at(-1);
  const buildTools = path.dirname(path.dirname(jar));
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const aapt2 = path.join(buildTools, 'aapt2' + suffix);
  const keytool = path.join(path.dirname(command), 'keytool' + suffix);
  const platforms = path.join(path.dirname(path.dirname(buildTools)), 'platforms');
  const androidJar = fs.existsSync(platforms)
    ? fs
        .readdirSync(platforms)
        .sort()
        .reverse()
        .map((version) => path.join(platforms, version, 'android.jar'))
        .find((file) => fs.existsSync(file))
    : undefined;
  assert.ok(
    fs.existsSync(aapt2) && androidJar,
    'Android SDK build tools and a platform jar are required',
  );
  return { java: command, jar, aapt2, keytool, androidJar };
}

// A throwaway, unencrypted test key lives only in the OS temp directory. It
// never enters the repository and signs nothing that ships.
function signedFixture(directory, dn = releaseDn) {
  const { java, jar, aapt2, keytool, androidJar } = toolchain(),
    keystore = path.join(directory, 'fixture.jks');
  const manifest = path.join(directory, 'AndroidManifest.xml'),
    unsigned = path.join(directory, 'unsigned.apk'),
    signed = path.join(directory, 'signed.apk');
  fs.writeFileSync(
    manifest,
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.localcodex.control" android:versionCode="1" android:versionName="0.0.1"/>\n',
  );
  execFileSync(aapt2, ['link', '-o', unsigned, '--manifest', manifest, '-I', androidJar], {
    windowsHide: true,
  });
  execFileSync(
    keytool,
    [
      '-genkeypair',
      '-keystore',
      keystore,
      '-storepass',
      'fixturepass',
      '-keypass',
      'fixturepass',
      '-alias',
      'fixture',
      '-keyalg',
      'RSA',
      '-keysize',
      '2048',
      '-validity',
      '1',
      '-dname',
      dn,
    ],
    { windowsHide: true, stdio: 'ignore' },
  );
  execFileSync(
    java,
    [
      '-jar',
      jar,
      'sign',
      '--ks',
      keystore,
      '--ks-pass',
      'pass:fixturepass',
      '--key-pass',
      'pass:fixturepass',
      '--ks-key-alias',
      'fixture',
      '--out',
      signed,
      unsigned,
    ],
    { windowsHide: true, stdio: 'ignore' },
  );
  return { unsigned, signed };
}

test('the exempted on-device debug certificate passes by exact fingerprint only', () => {
  const exempt = [{ dn: debugDn, sha256: exemptDebugSha256 }];
  assert.deepEqual(assertReleaseCertificates(exempt), exempt);
  assert.equal(
    assertReleaseCertificates([{ dn: debugDn, sha256: exemptDebugSha256.toUpperCase() }]).length,
    1,
  );
});

test('a debug certificate with any other (or no) fingerprint is still refused', () => {
  assert.throws(
    () => assertReleaseCertificates([{ dn: debugDn, sha256: otherSha256 }]),
    /Android Debug/,
  );
  assert.throws(() => assertReleaseCertificates([{ dn: debugDn }]), /Android Debug/);
  assert.throws(
    () =>
      assertReleaseCertificates([{ dn: debugDn, sha256: exemptDebugSha256.slice(0, 63) + '0' }]),
    /Android Debug/,
  );
});

test('the exempt fingerprint does not rescue multi-signer APKs', () => {
  const exemptSigner = { dn: debugDn, sha256: exemptDebugSha256 };
  const releaseSigner = { dn: releaseDn, sha256: otherSha256 };
  assert.throws(() => assertReleaseCertificates([exemptSigner, releaseSigner]), /Android Debug/);
  assert.throws(() => assertReleaseCertificates([releaseSigner, exemptSigner]), /Android Debug/);
  // 非 Debug 多签规则不变：全部非 Debug 证书仍可通过。
  assert.equal(
    assertReleaseCertificates([
      releaseSigner,
      { dn: 'CN=CMC Second, O=Test', sha256: 'b'.repeat(64) },
    ]).length,
    2,
  );
});

test('the debug-signed fixture is refused by real apksigner', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-signature-'));
  try {
    const { signed } = signedFixture(directory, debugDn);
    assert.throws(() => verifyReleaseApk(signed), /Android Debug/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a release-signed APK passes while its unsigned source does not', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-signature-'));
  try {
    const { unsigned, signed } = signedFixture(directory);
    const checked = verifyReleaseApk(signed);
    assert.match(checked.certificateDn, /CN=CMC Fixture Release/);
    assert.equal(checked.certificateSha256.length, 64);
    assert.throws(() => verifyReleaseApk(unsigned), /未通过 apksigner 验证/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the publishing CLI records the certificate of a real signed fixture', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-signature-'));
  try {
    const { signed } = signedFixture(directory),
      target = path.join(directory, 'downloads');
    const metadataPath = path.join(directory, 'output-metadata.json');
    fs.writeFileSync(
      metadataPath,
      JSON.stringify({
        applicationId: 'com.localcodex.control',
        elements: [{ versionName: '0.0.1', versionCode: 1 }],
      }),
    );
    const result = execFileSync(
      process.execPath,
      [
        path.join(import.meta.dirname, 'publish-android.mjs'),
        '--apk',
        signed,
        '--metadata',
        metadataPath,
        '--target',
        target,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    const published = JSON.parse(fs.readFileSync(path.join(target, 'android.json'), 'utf8'));
    assert.equal(
      published.sha256,
      createHash('sha256').update(fs.readFileSync(signed)).digest('hex'),
    );
    assert.match(JSON.parse(result).signature, /CN=CMC Fixture Release/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the publishing CLI refuses a debug-signed fixture', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-signature-'));
  try {
    const { signed } = signedFixture(directory, debugDn),
      target = path.join(directory, 'downloads');
    const metadataPath = path.join(directory, 'output-metadata.json');
    fs.writeFileSync(
      metadataPath,
      JSON.stringify({
        applicationId: 'com.localcodex.control',
        elements: [{ versionName: '0.6.629', versionCode: 601 }],
      }),
    );
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            path.join(import.meta.dirname, 'publish-android.mjs'),
            '--apk',
            signed,
            '--metadata',
            metadataPath,
            '--target',
            target,
          ],
          { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
        ),
      /Android Debug/,
    );
    assert.equal(fs.existsSync(target), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
