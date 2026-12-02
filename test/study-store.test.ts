import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openStudyStore } from '../apps/desktop/src/study-store.mjs';

test('the local archive survives restart and updates its full-text index transactionally', () => {
  const folder = mkdtempSync(join(tmpdir(), 'symind-store-'));
  try {
    const path = join(folder, 'symind-study.sqlite');
    const first = openStudyStore(path);
    let id: string;
    try {
      const note = first.create({ title: 'Café circuits', body: 'Synthetic resistor exercise' }, 400);
      id = note.id;
      assert.equal(note.revision, 1);
      assert.deepEqual(first.read(id), note);
      assert.equal(first.search('CAFE resistor')[0]?.id, id);
      assert.deepEqual(first.search('resistor OR mystery'), []);
    } finally { first.close(); }

    const second = openStudyStore(path);
    try {
      assert.equal(second.read(id)?.createdAt, 400);
      assert.equal(second.search('circuits')[0]?.id, id);
      assert.equal(second.update(id, 99, { title: 'Uncommitted', body: '' }, 490), null);
      const edit = second.update(id, 1, { title: 'Study notes', body: 'Synthetic optics exercise' }, 390);
      assert.equal(edit.revision, 2);
      assert.equal(edit.updatedAt, 400);
      assert.deepEqual(second.search('resistor'), []);
      assert.equal(second.search('optics')[0]?.id, id);
      assert.equal(second.remove(id, 1), false);
      assert.equal(second.remove(id, 2), true);
      assert.equal(second.read(id), null);
      assert.deepEqual(second.search('optics'), []);
    } finally { second.close(); }

    const third = openStudyStore(path);
    try { assert.equal(third.read(id), null); }
    finally { third.close(); }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('opens no unrelated or newer database and bounds inputs and search results', () => {
  const folder = mkdtempSync(join(tmpdir(), 'symind-store-'));
  try {
    const unrelated = join(folder, 'unrelated.sqlite');
    const raw = new DatabaseSync(unrelated);
    raw.exec('CREATE TABLE existing(secret TEXT)');
    raw.close();
    assert.throws(() => openStudyStore(unrelated), /not a supported/);
    const untouched = new DatabaseSync(unrelated);
    try {
      assert.equal(untouched.prepare('PRAGMA application_id').get()?.application_id, 0);
      assert.equal(untouched.prepare('SELECT count(*) AS count FROM sqlite_schema').get()?.count, 1);
    } finally { untouched.close(); }

    const local = join(folder, 'study.sqlite');
    const store = openStudyStore(local);
    try {
      assert.throws(() => store.create({ title: ' ', body: 'empty title' }), /up to 160/);
      assert.throws(() => store.create({ title: 'Note', body: 'é'.repeat(32_769) }), /64 KiB/);
      assert.throws(() => store.search('a '.repeat(13)), /12 words/);
      assert.deepEqual(store.search('""*%'), []);
      for (let i = 0; i < 35; i++) store.create({ title: `Fixture ${i}`, body: 'synthetic' }, i);
      assert.equal(store.search('synthetic').length, 30);
    } finally { store.close(); }
    const newer = new DatabaseSync(local);
    newer.exec('PRAGMA user_version = 2');
    newer.close();
    assert.throws(() => openStudyStore(local), /not a supported/);
    assert.throws(() => openStudyStore('relative.sqlite'), /absolute path/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('device-local backup verifies one compact copy, keeps search intact, and never overwrites an existing folder', () => {
  const folder = mkdtempSync(join(tmpdir(), 'symind-backup-'));
  try {
    const primary = openStudyStore(join(folder, 'symind-study.sqlite'));
    const output = join(folder, 'Backup with spaces');
    try {
      const note = primary.create({ title: 'Before backup', body: 'Synthetic diffraction note' }, 100);
      const existing = join(folder, 'existing');
      mkdirSync(existing);
      writeFileSync(join(existing, 'keep.txt'), 'keep');
      assert.throws(() => primary.backupToNewFolder(existing), { code: 'EEXIST' });
      assert.deepEqual(readdirSync(existing), ['keep.txt']);
      assert.throws(() => primary.backupToNewFolder('relative-backup'), /absolute backup folder/);
      const copyPath = primary.backupToNewFolder(output);
      assert.equal(copyPath, join(output, 'symind-study.sqlite'));
      assert.deepEqual(readdirSync(output), ['symind-study.sqlite']);
      primary.update(note.id, 1, { title: 'After backup', body: 'Synthetic geology note' }, 200);
      assert.throws(() => primary.backupToNewFolder(output), { code: 'EEXIST' });
      const copy = openStudyStore(copyPath);
      try {
        assert.deepEqual(copy.read(note.id), note);
        assert.equal(copy.search('diffraction')[0]?.id, note.id);
        assert.deepEqual(copy.search('geology'), []);
        assert.equal(primary.search('geology')[0]?.id, note.id);
      } finally { copy.close(); }
    } finally { primary.close(); }
    const failed = join(folder, 'failed backup');
    assert.throws(() => primary.backupToNewFolder(failed));
    assert.equal(existsSync(failed), false);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('portable notes export restores searchable content without touching existing notes', () => {
  const folder = mkdtempSync(join(tmpdir(), 'symind-portable-'));
  const source = openStudyStore(join(folder, 'source.sqlite'));
  const target = openStudyStore(join(folder, 'target.sqlite'));
  try {
    const created = source.create({ title: 'Synthetic notes', body: 'Day one' }, 120);
    const edited = source.update(created.id, 1, { title: 'Revised notes', body: 'Unicode 藻類 café' }, 180);
    const exportText = source.exportNotes(200);
    const data = JSON.parse(exportText);
    assert.deepEqual(data, { format: 'symind-notes', version: 1, exportedAt: 200, notes: [edited] });
    const badRows = [
      { ...data, version: 2 },
      { ...data, notes: [edited, { ...edited, id: edited.id.toUpperCase() }] },
      { ...data, notes: [{ ...edited, updatedAt: 119 }] },
      { ...data, notes: [edited, { ...edited, id: 'bad', body: 'second item invalid' }] },
    ];
    for (const bad of badRows) {
      assert.throws(() => target.restoreNotesIntoEmptyArchive(JSON.stringify(bad)), /not a supported/);
      assert.equal(target.read(created.id), null);
    }
    assert.throws(() => target.restoreNotesIntoEmptyArchive('é'.repeat(8_388_609)), /16 MiB/);
    assert.equal(target.restoreNotesIntoEmptyArchive(exportText), 1);
    assert.deepEqual(target.read(created.id), edited);
    assert.equal(target.search('cafe')[0]?.id, created.id);
    assert.throws(() => target.restoreNotesIntoEmptyArchive(exportText), /requires an empty/);
    assert.deepEqual(target.read(created.id), edited);
    assert.equal(target.update(created.id, 2, { title: 'Recovered', body: 'Local' }, 201).revision, 3);
  } finally {
    target.close();
    source.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
