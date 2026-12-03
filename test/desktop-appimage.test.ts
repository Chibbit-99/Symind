import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readOnlyFuseMount } from '../apps/desktop/dev/appimage-acceptance-policy.mjs';
import { assertType2Image, isUnavailableFuseProbe } from '../scripts/desktop-appimage-acceptance.mjs';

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
