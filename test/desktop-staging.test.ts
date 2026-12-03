import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acceptanceExecutable, stageDesktopAcceptance } from '../scripts/stage-desktop-acceptance.mjs';

async function fixture(t, sourceSize = 0) {
  const root = await mkdtemp(join(tmpdir(), 'symind-staging-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = join(root, 'runtime');
  await mkdir(join(runtime, 'resources'), { recursive: true });
  await writeFile(acceptanceExecutable(runtime), 'stub');
  await writeFile(join(runtime, 'resources', 'runtime-data'), Buffer.alloc(sourceSize));
  return { runtime, root };
}

test('CI staging includes only the archive app allowlist and reports split byte counts', async t => {
  const { runtime } = await fixture(t, 25);
  const result = await stageDesktopAcceptance(runtime, '0.0.1');
  const payload = join(runtime, 'resources', 'app');
  assert.deepEqual((await readdir(payload)).sort(), ['dev', 'package.json', 'renderer', 'src']);
  assert.deepEqual((await readdir(join(payload, 'dev'))).sort(), [
    'appimage-acceptance-policy.mjs', 'archive-preload.cjs', 'archive-staged-entry.mjs', 'archive-window-policy.mjs', 'archive-window.mjs',
  ]);
  assert.deepEqual((await readdir(join(payload, 'renderer'))).sort(), ['archive.css', 'archive.html', 'archive.js', 'notes.js']);
  assert.deepEqual((await readdir(join(payload, 'src'))).sort(), [
    'archive-actions.mjs', 'archive-files.mjs', 'archive-host.mjs', 'archive-path.mjs',
    'archive-pickers.mjs', 'archive-storage-worker.mjs', 'archive-storage.mjs', 'local-notes-worker.mjs',
    'local-notes.mjs', 'study-store.mjs',
  ]);
  assert.deepEqual(JSON.parse(await readFile(join(payload, 'package.json'), 'utf8')), {
    name: 'symind-synthetic-acceptance', private: true, version: '0.0.1', main: 'dev/archive-staged-entry.mjs',
  });
  assert.equal(result.runtimeBytes, 29);
  assert(result.payloadBytes > 1000);
  assert(result.payloadBytes < 120_000);
  await assert.rejects(stageDesktopAcceptance(runtime, '0.0.2'), /Refusing to replace/);

  const second = await fixture(t, 3);
  await stageDesktopAcceptance(second.runtime, '0.0.2');
  const secondManifest = JSON.parse(await readFile(join(second.runtime, 'resources', 'app', 'package.json'), 'utf8'));
  assert.equal(secondManifest.version, '0.0.2');
  assert.equal(secondManifest.name, 'symind-synthetic-acceptance');
});

test('CI staging refuses a packaged runtime and an unapproved acceptance version', async t => {
  const { runtime } = await fixture(t);
  await assert.rejects(stageDesktopAcceptance(runtime, '../real'), /Unknown acceptance version/);
  const installed = join(runtime, 'resources', 'app.asar');
  await writeFile(installed, 'unchanged');
  await assert.rejects(stageDesktopAcceptance(runtime, '0.0.1'), /Refusing to replace/);
  assert.equal(await readFile(installed, 'utf8'), 'unchanged');
});
