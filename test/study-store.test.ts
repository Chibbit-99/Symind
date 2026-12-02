import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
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
