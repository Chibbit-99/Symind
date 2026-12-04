import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readOnlyFuseMount } from '../apps/desktop/dev/appimage-acceptance-policy.mjs';
import { assertExtractedAppImagePayload, assertType2Image, isUnavailableFuseProbe } from '../scripts/desktop-appimage-acceptance.mjs';
import { acceptanceExecutable, acceptancePayloadReceipt, stageDesktopAcceptance } from '../scripts/stage-desktop-acceptance.mjs';

test('mount evidence requires an exact, read-only FUSE mount point, not path or environment heuristics', () => {
  const mountinfo = [
    '128 35 0:137 / /tmp/.mount_Symind\\040probe ro,nosuid,nodev - fuse.Symind /tmp/Probe.AppImage rw',
    '129 35 0:138 / /tmp/readwrite rw,nosuid - fuse.Symind source rw',
    '130 35 0:139 / /tmp/notfuse ro - ext4 source rw',
    'malformed line',
  ].join('\n');
  assert.equal(readOnlyFuseMount(mountinfo, '/tmp/.mount_Symind probe'), true);
  assert.equal(readOnlyFuseMount(mountinfo, '/tmp/.mount_Symind'), false);
  assert.equal(readOnlyFuseMount(mountinfo, '/tmp/readwrite'), false);
  assert.equal(readOnlyFuseMount(mountinfo, '/tmp/notfuse'), false);
});

test('only recognized FUSE environment failures can skip the mounted AppImage checks', () => {
  assert.equal(isUnavailableFuseProbe('fusermount3: mount failed: Operation not permitted'), true);
  assert.equal(isUnavailableFuseProbe('fuse: failed to open /dev/fuse: Permission denied'), true);
  assert.equal(isUnavailableFuseProbe('Cannot mount AppImage, please check your FUSE setup'), false);
  assert.equal(isUnavailableFuseProbe('AppRun failed or Chromium crashed'), false);
});

test('AppImage header validation distinguishes Type 2 ELF from bare ELF or truncated output', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'symind-appimage-unit-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const file = join(fixture, 'test.AppImage');
  const header = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0x41, 0x49, 2]);
  await writeFile(file, header);
  await assertType2Image(file);
  await writeFile(file, header.subarray(0, 7));
  await assert.rejects(assertType2Image(file), /Expected AppImage Type 2 ELF/);
  header[10] = 1;
  await writeFile(file, header);
  await assert.rejects(assertType2Image(file), /Expected AppImage Type 2 ELF/);
});

test('synthetic AppImage proof compares each extracted app tree and always removes private extraction files', {
  skip: process.platform !== 'linux',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'symind-appimage-payload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const v1 = join(root, 'v1');
  const v2 = join(root, 'v2');
  for (const [dir, version] of [[v1, '0.0.1'], [v2, '0.0.2']]) {
    await mkdir(join(dir, 'resources'), { recursive: true });
    await writeFile(acceptanceExecutable(dir), 'synthetic executable stub');
    await stageDesktopAcceptance(dir, version);
  }
  const [expected1, expected2] = await Promise.all([acceptancePayloadReceipt(v1), acceptancePayloadReceipt(v2)]);
  assert.notDeepEqual(expected1, expected2);
  const image = join(root, 'test-extractor');
  // Unit fixture checks our extraction invocation, comparison and cleanup.
  // It does not parse an AppImage. Existing desktop CI exercises the real pinned runtime.
  const extractor = [
    '#!/bin/sh', 'set -eu', 'test "$#" -eq 2', 'test "$1" = --appimage-extract',
    'test "$2" = usr/lib/symind-synthetic/resources/app',
    'test "$HOME" = "$PWD"', 'test "$TMPDIR" = "$PWD"',
    'test "$(stat -c %a .)" = 700',
    'if [ "$MODE" = escape ]; then ln -s "$ROOT" squashfs-root; exit 0; fi',
    'mkdir -p squashfs-root/usr/lib/symind-synthetic/resources',
    'cp -R -- "$SOURCE/resources/app" squashfs-root/usr/lib/symind-synthetic/resources/app',
    'if [ "$MODE" = extra ]; then touch squashfs-root/usr/lib/symind-synthetic/resources/app/extra; fi',
    'if [ "$MODE" = link ]; then',
    '  target=squashfs-root/usr/lib/symind-synthetic/resources/app/dev/archive-window.mjs',
    '  rm -- "$target"; ln -s "$SOURCE/resources/app/dev/archive-window.mjs" "$target"',
    'fi',
    'if [ "$MODE" = fail ]; then exit 9; fi', '',
  ].join('\n');
  await writeFile(image, extractor, { mode: 0o700 });
  const workspace = join(root, 'private work');
  await mkdir(workspace, { mode: 0o700 });
  await mkdir(join(root, 'usr', 'lib', 'symind-synthetic'), { recursive: true });
  const proof = (source: string, expected: typeof expected1, mode = 'match') =>
    assertExtractedAppImagePayload(image, workspace, { PATH: '/usr/bin:/bin', SOURCE: source, MODE: mode, ROOT: root }, expected);
  assert.equal(await proof(v1, expected1), expected1.length);
  assert.deepEqual(await readdir(workspace), []);
  assert.equal(await proof(v2, expected2), expected2.length);
  assert.deepEqual(await readdir(workspace), []);
  await assert.rejects(proof(v2, expected1), /differ from the verified staging tree/);
  assert.deepEqual(await readdir(workspace), []);
  await assert.rejects(proof(v1, expected1, 'extra'), /Unexpected synthetic app payload entry/);
  assert.deepEqual(await readdir(workspace), []);
  await assert.rejects(proof(v1, expected1, 'link'), /Expected unlinked regular synthetic payload files/);
  assert.deepEqual(await readdir(workspace), []);
  await assert.rejects(proof(v1, expected1, 'fail'), /Could not extract the synthetic/);
  assert.deepEqual(await readdir(workspace), []);
  await assert.rejects(proof(v1, expected1, 'escape'), /stay in the private extraction/);
  assert.deepEqual(await readdir(workspace), []);
});
