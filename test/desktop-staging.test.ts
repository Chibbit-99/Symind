import assert from 'node:assert/strict';
import { cp, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acceptanceExecutable, acceptancePayloadReceipt, stageDesktopAcceptance } from '../scripts/stage-desktop-acceptance.mjs';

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

async function copiedPayload(t) {
  const { runtime, root } = await fixture(t);
  await stageDesktopAcceptance(runtime, '0.0.2');
  const installed = join(root, 'installed');
  await cp(runtime, installed, { recursive: true });
  return { runtime, installed, payload: join(installed, 'resources', 'app') };
}

test('the installed app receipt covers every staged file and detects a same-length preload change', async t => {
  const { runtime, installed, payload } = await copiedPayload(t);
  const expected = await acceptancePayloadReceipt(runtime);
  const before = await acceptancePayloadReceipt(installed);
  assert.deepEqual(before, expected);
  assert.equal(before.length, 20);
  assert.deepEqual(before.map(({ name }) => name), before.map(({ name }) => name).sort());

  const preload = join(payload, 'dev', 'archive-preload.cjs');
  const changed = await readFile(preload);
  changed[0] = (changed[0] ?? 0) ^ 1;
  await writeFile(preload, changed);
  const modified = await acceptancePayloadReceipt(installed);
  const differences = modified.filter((entry, i) => entry.sha256 !== expected[i]?.sha256);
  assert.deepEqual(differences.map(({ name, bytes }) => [name, bytes]), [['dev/archive-preload.cjs', changed.length]]);
  assert.notDeepEqual(modified, expected);
});

test('the installed app receipt rejects missing and extra paths, hard links, and oversized files', async t => {
  const { runtime, installed, payload } = await copiedPayload(t);
  const preload = join(payload, 'dev', 'archive-preload.cjs');
  const extra = join(payload, 'src', 'stale.js');
  const original = join(runtime, 'resources', 'app', 'dev', 'archive-preload.cjs');
  await writeFile(extra, 'synthetic extra app file');
  await assert.rejects(acceptancePayloadReceipt(installed), /Unexpected synthetic app payload entry/);
  await rm(extra);

  await rm(preload);
  await assert.rejects(acceptancePayloadReceipt(installed), /Missing synthetic app payload entry/);
  await link(original, preload);
  await assert.rejects(acceptancePayloadReceipt(installed), /regular synthetic payload files/);
  await rm(preload);

  await writeFile(preload, Buffer.alloc(512 * 1024 + 1));
  await assert.rejects(acceptancePayloadReceipt(installed), /exceeds its byte limit/);
});

test('on Linux the installed app receipt refuses an outright symlink', { skip: process.platform !== 'linux' }, async t => {
  const { runtime, installed, payload } = await copiedPayload(t);
  const preload = join(payload, 'dev', 'archive-preload.cjs');
  await rm(preload);
  await symlink(join(runtime, 'resources', 'app', 'dev', 'archive-preload.cjs'), preload);
  await assert.rejects(acceptancePayloadReceipt(installed), /regular synthetic payload files/);
});
