import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { verifyReleaseApk } from './android-signature.mjs';

const defaultTarget = () => fileURLToPath(new URL('../public/downloads/', import.meta.url));

// `verify` is injectable so the server-only CI job can exercise the write path
// without an Android SDK; the CLI below always uses real apksigner.
export async function publishAndroidRelease({
  apk,
  metadataPath,
  notes = '',
  targets = [defaultTarget()],
  verify = verifyReleaseApk,
}) {
  const metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
  if (metadata.applicationId !== 'com.localcodex.control' || metadata.elements?.length !== 1)
    throw Error('Expected one production Android APK');
  const element = metadata.elements[0],
    bytes = await fs.readFile(apk);
  const signature = verify(apk);
  const release = {
    packageName: metadata.applicationId,
    versionName: element.versionName,
    versionCode: element.versionCode,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    notes,
    publishedAt: new Date().toISOString(),
  };
  if (!Number.isInteger(release.versionCode) || release.versionCode < 1 || !release.versionName)
    throw Error('Invalid Android build metadata');
  for (const target of targets) {
    if (!target) throw Error('Missing target directory');
    await fs.mkdir(target, { recursive: true });
    for (const [name, content] of [
      ['android.apk', bytes],
      ['android.json', JSON.stringify(release, null, 2) + '\n'],
    ]) {
      const file = path.join(target, name);
      await fs.writeFile(file + '.pending', content);
      await fs.rename(file + '.pending', file);
    }
  }
  return {
    versionName: release.versionName,
    versionCode: release.versionCode,
    size: release.size,
    signature: signature.certificateDn,
    targets,
  };
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
  const args = process.argv.slice(2);
  const value = (name) => {
    const index = args.indexOf(name);
    return index < 0 ? undefined : args[index + 1];
  };
  const apk = value('--apk'),
    metadataPath = value('--metadata');
  if (!apk || !metadataPath) {
    console.error(
      'Usage: node scripts/publish-android.mjs --apk APK --metadata output-metadata.json [--notes-file notes.txt] [--target downloads-directory]',
    );
    process.exitCode = 2;
  } else {
    const targetIndices = args.flatMap((arg, index) => (arg === '--target' ? [index] : []));
    const targets = targetIndices.length
      ? targetIndices.map((index) => args[index + 1])
      : [defaultTarget()];
    try {
      const notesFile = value('--notes-file');
      const notes = notesFile ? await fs.readFile(notesFile, 'utf8') : '';
      console.log(
        JSON.stringify(await publishAndroidRelease({ apk, metadataPath, notes, targets })),
      );
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
