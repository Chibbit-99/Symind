import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, cp, lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchAcceptanceExecutable, withAcceptanceProfile } from './desktop-staged-acceptance.mjs';
import { assertStagedAcceptance } from './desktop-test-package.mjs';
import { acceptancePayloadReceipt } from './stage-desktop-acceptance.mjs';

const toolPins = {
  appimagetool: 'ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0',
  runtime: '2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d',
};
const fuseAccessErrors = /(?:\bfuse(?:rmount3?)?:.*(?:operation not permitted|permission denied|device not found|failed to open.*\/dev\/fuse)|\/dev\/fuse: (?:no such file|permission denied)|fusermount(?:3)? (?:not found|is not installed))/i;

export function isUnavailableFuseProbe(stderr) {
  return fuseAccessErrors.test(stderr);
}

export async function assertType2Image(path) {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(11);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (bytesRead !== header.length || !header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) ||
        !header.subarray(8, 11).equals(Buffer.from([0x41, 0x49, 2]))) throw new Error('Expected AppImage Type 2 ELF.');
  } finally { await file.close(); }
}

async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function verifyPinnedFile(path, expected) {
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular pinned build input.');
  assert.equal(await digest(path), expected, 'AppImage upstream binary checksum mismatch.');
}

async function packageFingerprint(path) {
  const before = await lstat(path);
  assert(before.isFile() && before.size > 0 && await realpath(path) === path,
    'Expected a canonical, nonempty desktop test package.');
  const sha256 = await digest(path);
  const after = await lstat(path);
  assert(after.isFile() && after.size === before.size && after.mtimeMs === before.mtimeMs &&
    after.dev === before.dev && after.ino === before.ino,
  'Desktop test package changed during checksum calculation.');
  return { bytes: before.size, sha256 };
}


async function createAppDir(dir, body) {
  await mkdir(dir, { mode: 0o755 });
  await writeFile(join(dir, 'AppRun'), `#!/bin/sh\nset -eu\n${body}\n`, { flag: 'wx', mode: 0o755 });
  await writeFile(join(dir, 'symind-acceptance.desktop'), [
    '[Desktop Entry]', 'Name=Symind Synthetic Acceptance', 'Type=Application',
    'Exec=AppRun', 'Icon=symind-acceptance', 'Categories=Education;', 'Terminal=false', '',
  ].join('\n'), { flag: 'wx' });
  const icon = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR42mOwSe+nKWIYtWDUglELRi0YtWDUglELRi0YtWDUglELhooFAPLkyD0vhr+7AAAAAElFTkSuQmCC';
  await writeFile(join(dir, 'symind-acceptance.png'), Buffer.from(icon, 'base64'), { flag: 'wx' });
}

function runChecked(executable, args, cwd, env, { timeout = 240_000, capture = false } = {}) {
  const result = spawnSync(executable, args, {
    cwd, env, timeout, shell: false, stdio: capture ? 'pipe' : 'inherit', encoding: 'utf8',
  });
  if (result.error) throw new Error('AppImage test subprocess could not run.');
  return result;
}

// Only for an AppImage just generated from our bounded synthetic staging tree
// with the pinned Type 2 runtime. This extracts application files, never AppRun.
export async function assertExtractedAppImagePayload(image, workspace, env, expected) {
  const scratch = await mkdtemp(join(workspace, 'verify-app-payload-'));
  try {
    const subdir = 'usr/lib/symind-synthetic';
    const result = runChecked(image, ['--appimage-extract', `${subdir}/resources/app`], scratch,
      { ...env, HOME: scratch, TMPDIR: scratch }, { timeout: 30_000, capture: true });
    assert.equal(result.status, 0, 'Could not extract the synthetic AppImage application payload.');
    const extracted = join(scratch, 'squashfs-root', subdir);
    assert.equal(await realpath(extracted), extracted, 'AppImage application payload must stay in the private extraction.');
    const actual = await acceptancePayloadReceipt(extracted);
    assert.deepEqual(actual, expected, 'Extracted AppImage application files differ from the verified staging tree.');
    return actual.length;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function buildImage({ tool, runtime, cwd, src, output, env }) {
  // AppImageTool normally adds -root-owned; override only this runner fixture.
  // Chromium's documented developer SUID helper requires that the executable
  // is owned by the current user and no sibling helper masks the override.
  const squash = ['-force-uid', String(process.getuid()), '-force-gid', String(process.getgid()), '-processors', '2'];
  const result = runChecked(tool, [
    '--appimage-extract-and-run', '--no-appstream', '--runtime-file', runtime,
    ...squash.map(value => `--mksquashfs-opt=${value}`), src, output,
  ], cwd, env);
  assert.equal(result.status, 0, 'Pinned AppImage build failed.');
  await assertType2Image(output);
}

async function fuseAvailable(options) {
  const { cwd, env } = options;
  let fuse;
  try {
    fuse = await lstat('/dev/fuse');
    await access('/dev/fuse', constants.R_OK | constants.W_OK);
  } catch (error) {
    if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    console.log('Mounted AppImage launch unavailable: no accessible /dev/fuse on this runner. Extract-and-run is tested separately.');
    return false;
  }
  assert(fuse.isCharacterDevice(), 'Expected /dev/fuse to be a character device.');
  const src = join(cwd, 'Probe.AppDir');
  // Independently prove a normal probe invocation reached a read-only FUSE
  // mount. This cannot pass via the fallback extractor or an env assertion.
  await createAppDir(src, `case "$(findmnt -nr -o FSTYPE --mountpoint "$APPDIR")" in
  fuse|fuse.*) ;;
  *) exit 9 ;;
esac
case ",$(findmnt -nr -o OPTIONS --mountpoint "$APPDIR")," in
  *,ro,*) echo SYMIND_FUSE_MOUNT_CONFIRMED ;;
  *) exit 10 ;;
esac`);
  const output = join(cwd, 'Probe-x86_64.AppImage');
  await buildImage({ ...options, src, output });
  const probe = runChecked(output, [], cwd, env, { capture: true, timeout: 25_000 });
  if (probe.status === 0) {
    assert.equal(probe.stdout.trim(), 'SYMIND_FUSE_MOUNT_CONFIRMED');
    console.log('Normal non-root AppImage probe confirmed a read-only FUSE mount.');
    return true;
  }
  if (isUnavailableFuseProbe(probe.stderr)) {
    console.log('Mounted AppImage launch unavailable: the runner refused the non-root FUSE probe. Extract-and-run is tested separately.');
    return false;
  }
  throw new Error('The normal AppImage FUSE probe failed unexpectedly.');
}

async function main() {
  const [, , first, second, toolArg, runtimeArg, ...extra] = process.argv;
  if (process.platform !== 'linux' || process.arch !== 'x64' || process.getuid() === 0 ||
      extra.length || ![first, second, toolArg, runtimeArg].every(value => value && isAbsolute(value))) {
    throw new Error('Use a non-root Linux x64 session and supply two staged runtimes plus pinned tool/runtime paths.');
  }
  const [v1, v2, tool, runtime] = await Promise.all([first, second, toolArg, runtimeArg].map(path => realpath(path)));
  assert.notEqual(v1, v2);
  await verifyPinnedFile(tool, toolPins.appimagetool);
  await verifyPinnedFile(runtime, toolPins.runtime);
  const helper = join(v1, 'chrome-sandbox');
  const helperFile = await lstat(helper);
  assert.equal(await realpath(helper), helper);
  assert(helperFile.isFile() && helperFile.uid === 0 && (helperFile.mode & 0o7777) === 0o4755);

  await withAcceptanceProfile(async cwd => {
    const env = { PATH: '/usr/bin:/bin', HOME: cwd, TMPDIR: cwd, LANG: 'C.UTF-8', ARCH: 'x86_64' };
    const images = [];
    for (const [staged, version] of [[v1, '0.0.1'], [v2, '0.0.2']]) {
      await assertStagedAcceptance(staged, version);
      const expectedPayload = await acceptancePayloadReceipt(staged);
      const src = join(cwd, `SymindSynthetic-${version}.AppDir`);
      await createAppDir(src, 'exec "$APPDIR/usr/lib/symind-synthetic/electron" "$@"');
      const appPayload = join(src, 'usr', 'lib', 'symind-synthetic');
      await mkdir(appPayload, { recursive: true });
      await cp(staged, appPayload, {
        recursive: true, filter: path => path !== join(staged, 'chrome-sandbox'),
      });
      const output = join(cwd, `SymindSynthetic-${version}-x86_64.AppImage`);
      await buildImage({ tool, runtime, cwd, src, output, env });
      await access(output, constants.X_OK);
      // Each real filename has a different portable home/config path. Neither
      // may capture the synthetic archive when these images are swapped.
      await mkdir(`${output}.home`);
      await mkdir(`${output}.config`);
      const fingerprint = await packageFingerprint(output);
      const extractedAppFiles = await assertExtractedAppImagePayload(output, cwd, env, expectedPayload);
      images.push({ path: output, version, fingerprint, extractedAppFiles });
      console.log(`Built synthetic AppImage ${version}: ${fingerprint.bytes} bytes; ${extractedAppFiles} application files matched staging after extraction (not published).`);
    }
    const mounted = await fuseAvailable({ tool, runtime, cwd, env });
    const exercise = async mode => withAcceptanceProfile(async (profile, profileEnv) => {
      for (const { path: image } of images) {
        await launchAcceptanceExecutable(image, mode === 'extract-and-run' ? ['--appimage-extract-and-run'] : [], profile, {
          ...env,
          DISPLAY: profileEnv.DISPLAY ?? '',
          XAUTHORITY: profileEnv.XAUTHORITY ?? '',
          HOME: profile,
          TMPDIR: profile,
          SYMIND_STAGED_ACCEPTANCE_ROOT: profileEnv.SYMIND_STAGED_ACCEPTANCE_ROOT,
          SYMIND_STAGED_ACCEPTANCE_TOKEN: profileEnv.SYMIND_STAGED_ACCEPTANCE_TOKEN,
          CHROME_DEVEL_SANDBOX: helper,
          SYMIND_APPIMAGE_MODE: mode,
          SYMIND_APPIMAGE_EXPECTED: image,
        });
      }
      console.log(`AppImage ${mode}: two real versioned files reopened and recovered one synthetic archive.`);
    });
    await exercise('extract-and-run');
    if (mounted) await exercise('mounted');

    for (const { path, fingerprint } of images) {
      assert.deepEqual(await packageFingerprint(path), fingerprint, 'AppImage bytes changed during acceptance.');
    }
    for (const { path, version, fingerprint, extractedAppFiles } of images) {
      console.log('Synthetic desktop package receipt: %s', JSON.stringify({
        testOnly: true, kind: 'appimage', platform: 'linux', arch: 'x64', version,
        artifact: basename(path), ...fingerprint,
        acceptance: { extractedAppFiles, extractAndRun: 'passed', mounted: mounted ? 'passed' : 'not-run' },
      }));
    }
  });
}

if (process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url)) await main();
