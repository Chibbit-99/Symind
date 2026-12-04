import { strict as assert } from 'node:assert';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { createArchiveActions } from '../apps/desktop/src/archive-actions.mjs';
import { archiveFileOperation } from '../apps/desktop/src/archive-files.mjs';
import { createArchivePickers } from '../apps/desktop/src/archive-pickers.mjs';
import { openStudyStore } from '../apps/desktop/src/study-store.mjs';

const stamp = () => new Date('2026-12-03T01:02:03Z');
const unexpected = () => { throw new Error('Unexpected dialog'); };

test('backup chooses an existing parent and proposes fresh children without reserving them', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'symind-archive-picker-'));
  t.after(() => rm(folder, { recursive: true, force: true }));

  const picker = createArchivePickers({
    selectFolder: request => {
      assert.match(request.title, /private local folder.*unencrypted/i);
      assert.match(request.detail, /inside this folder/);
      assert.equal('defaultPath' in request, false);
      return folder;
    },
    openFile: unexpected,
    saveFile: unexpected,
    now: stamp,
  });

  const [first, second] = await Promise.all([
    picker.chooseDestination('backup'),
    picker.chooseDestination('backup'),
  ]);
  assert(first && second);
  for (const output of [first, second]) {
    assert.equal(dirname(output), folder);
    assert.match(basename(output), /^Symind-backup-2026-12-03T01-02-03Z-[0-9a-f-]{36}$/);
  }
  assert.notEqual(first, second);
  assert.deepEqual(await readdir(folder), []);

  const archivePath = join(folder, 'active.sqlite');
  const db = openStudyStore(archivePath);
  try {
    db.create({ title: 'Fixture', body: 'Synthetic study note.' });
  } finally {
    db.close();
  }
  assert.equal((await stat(archiveFileOperation('backup', archivePath, first).path)).isFile(), true);
  assert.throws(() => archiveFileOperation('backup', archivePath, first), { code: 'EEXIST' });
});

test('export and recovery use distinct native choices without defaulting to synced folders', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'symind-restore-picker-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const active = join(folder, 'active.sqlite');
  const notes = join(folder, 'portable.json');
  const recovered = join(folder, 'recovered.sqlite');
  const events: string[] = [];
  const db = openStudyStore(active);
  const note = db.create({ title: 'Fixture', body: 'Synthetic notes across all subjects.' });
  db.close();

  const picker = createArchivePickers({
    selectFolder: unexpected,
    openFile: request => {
      assert.equal('defaultPath' in request, false);
      events.push(`open:${request.extensions.join(',')}`);
      return notes;
    },
    saveFile: request => {
      assert.equal('defaultPath' in request, false);
      events.push(`save:${request.suggestedName}`);
      return request.suggestedName.endsWith('.json') ? notes : recovered;
    },
  });
  const run = createArchiveActions({
    archivePath: active,
    ...picker,
    runOnStorage: (...args) => archiveFileOperation(...args),
  });

  assert.deepEqual(await run('export'), { status: 'complete' });
  assert.deepEqual(await run('restore-json'), { status: 'complete', count: 1 });
  assert.deepEqual(events, ['save:symind-notes.json', 'open:json', 'save:symind-recovered.sqlite']);

  const restored = openStudyStore(recovered, { readOnly: true });
  try { assert.deepEqual(restored.read(note.id), note); }
  finally { restored.close(); }

  assert.deepEqual(await run('restore-json'), { status: 'destination_exists' });
  assert.equal(await picker.chooseSource('restore-sqlite'), notes);
  assert.equal(events.at(-1), 'open:sqlite,sqlite3,db');
});

test('cancellation never starts storage and malformed picker results fail closed', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'symind-picker-cancel-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const ordinaryFile = join(folder, 'not-a-folder.txt');
  await writeFile(ordinaryFile, 'test');
  let storageCalls = 0;
  const make = (pickFolder, pickSource, pickDestination) => createArchiveActions({
    archivePath: ordinaryFile,
    ...createArchivePickers({ selectFolder: pickFolder, openFile: pickSource, saveFile: pickDestination }),
    runOnStorage: () => { storageCalls++; },
  });

  const cancel = () => null;
  const cases = make(cancel, cancel, cancel);
  assert.deepEqual(await cases('backup'), { status: 'cancelled' });
  assert.deepEqual(await cases('export'), { status: 'cancelled' });
  assert.deepEqual(await cases('restore-sqlite'), { status: 'cancelled' });
  let saveAsked = false;
  const cancelledSource = make(cancel, cancel, () => { saveAsked = true; return null; });
  assert.deepEqual(await cancelledSource('restore-json'), { status: 'cancelled' });
  assert.equal(saveAsked, false);

  const malformed = make(() => ordinaryFile, () => 'relative.json', () => 'relative.sqlite');
  assert.deepEqual(await malformed('backup'), { status: 'failed' });
  assert.deepEqual(await malformed('export'), { status: 'failed' });
  assert.deepEqual(await malformed('restore-json'), { status: 'failed' });
  assert.equal(storageCalls, 0);
  assert.deepEqual(await readdir(folder), ['not-a-folder.txt']);
});

test('verification uses a single detached source selector and has no destination', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'symind-detached-picker-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const selected = join(folder, 'named-backup.sqlite');
  const configured = join(folder, 'configured.sqlite');
  let cancel = true;
  const pickers = createArchivePickers({
    selectFolder: unexpected,
    saveFile: unexpected,
    openFile: options => {
      assert.match(options.title, /closed, detached Symind SQLite backup/);
      assert.deepEqual(options.extensions, ['sqlite', 'sqlite3', 'db']);
      assert.equal('defaultPath' in options, false);
      return cancel ? null : selected;
    },
  });
  const storage: unknown[][] = [];
  const run = createArchiveActions({
    archivePath: configured,
    ...pickers,
    runOnStorage: (...args) => {
      storage.push(args);
      return { count: 0, path: selected };
    },
  });
  assert.deepEqual(await run('verify-backup'), { status: 'cancelled' });
  assert.deepEqual(storage, []);
  cancel = false;
  assert.deepEqual(await run('verify-backup'), { status: 'complete', count: 0 });
  assert.deepEqual(storage, [['verify-backup', { selected, archivePath: configured }]]);
  await assert.rejects(pickers.chooseDestination('verify-backup'), /Unsupported archive destination/);
  assert.throws(() => archiveFileOperation('verify-backup', { selected, archivePath: configured }, selected), /does not write/);
  assert.deepEqual(await readdir(folder), []);
});
