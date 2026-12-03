import { mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  ARCHIVE_ORIGIN, archiveAssetResponse, disposableExportSelection, isArchiveRequest, trustedArchiveFrame,
} from '../apps/desktop/dev/archive-window-policy.mjs';
import { ARCHIVE_PANEL_URL } from '../apps/desktop/src/archive-host.mjs';

test('development protocol serves exactly four bundled archive assets and denies HTTP, queries and writes', async () => {
  const panel = await archiveAssetResponse({ url: ARCHIVE_PANEL_URL, method: 'GET' });
  assert.equal(panel.status, 200);
  assert.match(panel.headers.get('Content-Type') ?? '', /^text\/html/);
  assert.match(panel.headers.get('Content-Security-Policy') ?? '', /default-src 'none'.*frame-ancestors 'none'/);
  assert.match(await panel.text(), /Recover from SQLite backup/);

  for (const [path, mime] of [['archive.css', 'text/css'], ['archive.js', 'text/javascript'], ['notes.js', 'text/javascript']]) {
    const response = await archiveAssetResponse({ url: `${ARCHIVE_ORIGIN}/${path}`, method: 'GET' });
    assert.equal(response.status, 200);
    assert((response.headers.get('Content-Type') ?? '').startsWith(mime));
  }
  for (const [url, method] of [
    [ARCHIVE_PANEL_URL, 'POST'], [ARCHIVE_PANEL_URL, 'HEAD'], [`${ARCHIVE_PANEL_URL}?query`, 'GET'],
    ['symind://desktop/../src/study-store.mjs', 'GET'], ['symind://other/archive.html', 'GET'],
    ['https://desktop/archive.html', 'GET'], ['file:///archive.html', 'GET'],
  ]) {
    assert.equal(isArchiveRequest(url, method), false);
    assert.equal((await archiveAssetResponse({ url, method })).status, 404);
  }
});

test('archive preload identity accepts only the attached native window and exact live main frame', () => {
  const frame = {
    detached: false, parent: null, url: ARCHIVE_PANEL_URL, origin: ARCHIVE_ORIGIN,
    frameTreeNodeId: 10, processId: 20, routingId: 30,
  };
  const contents = { isDestroyed: () => false, mainFrame: frame };
  assert.equal(trustedArchiveFrame(contents, contents, frame), '10:20:30');
  assert.equal(trustedArchiveFrame(contents, {}, frame), null);
  for (const candidate of [
    null,
    { ...frame, parent: frame },
    { ...frame, detached: true },
    { ...frame, origin: 'https://desktop' },
    { ...frame, url: `${ARCHIVE_PANEL_URL}#fragment` },
    { ...frame, frameTreeNodeId: frame.frameTreeNodeId + 1 },
    { ...frame, processId: frame.processId + 1 },
    { ...frame, routingId: frame.routingId + 1 },
    { ...frame, get url() { throw new Error('Disposed'); } },
  ]) {
    assert.equal(trustedArchiveFrame(contents, contents, candidate), null);
  }
  const destroyed = { ...contents, isDestroyed: () => true };
  assert.equal(trustedArchiveFrame(destroyed, destroyed, frame), null);
});

test('manual native chooser accepts cancellation or its exact canonical disposable destination only', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'symind-export-policy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, 'nativechooser.json');
  assert.equal(await disposableExportSelection(output, null), null);
  assert.equal(await disposableExportSelection(output, output), output);
  await assert.rejects(disposableExportSelection(output, join(root, 'different.json')), /one disposable export/);
  await assert.rejects(disposableExportSelection(output, join(dirname(root), 'nativechooser.json')), /one disposable export/);
  await assert.rejects(disposableExportSelection(output, 'nativechooser.json'), /one disposable export/);
  await assert.rejects(disposableExportSelection(output, `${output}\0fake`), /one disposable export/);

  const alias = join(root, 'alias');
  await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(disposableExportSelection(join(alias, 'nativechooser.json'), join(alias, 'nativechooser.json')), /one disposable export/);
});
