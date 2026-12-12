import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { archiveFileOperation, isArchiveCommand } from '../apps/desktop/src/archive-files.mjs';
import { createArchiveActions } from '../apps/desktop/src/archive-actions.mjs';
import { desktopArchivePath } from '../apps/desktop/src/archive-path.mjs';
import { openStudyStore, verifyStudyBackup } from '../apps/desktop/src/study-store.mjs';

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

test('a SQLite backup above the portable limit restores every note into a fresh profile', () => {
  const folder = mkdtempSync(join(tmpdir(), 'symind-full-recovery-'));
  const profile = join(folder, 'new profile');
  mkdirSync(profile);
  const targetPath = join(profile, 'symind-study.sqlite');
  const cli = fileURLToPath(new URL('../scripts/study-archive.mjs', import.meta.url));
  const verify = (...paths: string[]) => spawnSync(process.execPath, [cli, 'verify-recovery-sqlite', ...paths], {
    encoding: 'utf8', timeout: 30_000,
    cwd: folder, env: { ...process.env, TMPDIR: profile, TMP: profile, TEMP: profile },
  });
  try {
    const source = openStudyStore(join(folder, 'original.sqlite'));
    let saved: ReturnType<typeof source.create>;
    let backup: string;
    try {
      source.create({ title: 'Archived example', body: 'Early example' }, 100);
      const note = source.create({ title: 'Refraction', body: 'Synthetic optics note' }, 110);
      saved = source.update(note.id, 1, { title: 'Refraction', body: 'Synthetic prism note' }, 120);
      const largeBody = 'synthetic filler '.repeat(3855);
      for (let i = 0; i < 258; i++) source.create({ title: `Archive fixture ${i}`, body: largeBody }, i + 200);
      assert.throws(() => source.exportNotes(), /exceeds 16 MiB/);
      backup = source.backupToNewFolder(join(folder, 'Backup'));
      source.remove(note.id, 2);
    } finally { source.close(); }

    assert.equal(verifyStudyBackup(backup), 260, 'The detached check is not limited to portable JSON sizes.');
    const restore = openStudyStore(targetPath);
    try {
      assert.equal(restore.restoreBackupIntoEmptyArchive(backup), 260);
      assert.throws(() => restore.restoreBackupIntoEmptyArchive(backup), /requires an empty/);
    } finally { restore.close(); }
    const reopened = openStudyStore(targetPath);
    let recoveredBackup: string;
    try {
      assert.deepEqual(reopened.read(saved.id), saved);
      assert.equal(reopened.search('prism')[0]?.id, saved.id);
      recoveredBackup = reopened.backupToNewFolder(join(folder, 'Recovery copy'));
    } finally { reopened.close(); }

    const backupBefore = readFileSync(backup);
    const recoveryBefore = readFileSync(targetPath);
    const recoveredBefore = readFileSync(recoveredBackup);
    const equal = verify(backup, recoveredBackup);
    assert.equal(equal.status, 0, equal.error?.message ?? equal.stderr);
    assert.equal(equal.stderr, '');
    assert.equal(equal.stdout, 'Recovered SQLite note records match. Verified 260 note(s). No files changed.\n');
    for (const paths of [[backup, backup], [backup, 'relative.sqlite'], [backup, recoveredBackup, 'extra']]) {
      const refused = verify(...paths);
      assert.equal(refused.status, 1);
      assert.equal(refused.stdout, '');
      assert.equal(refused.stderr, 'Symind archive: Could not compare two separate detached Symind SQLite backups.\n');
    }
    assert.deepEqual(readFileSync(backup), backupBefore);
    assert.deepEqual(readFileSync(targetPath), recoveryBefore);
    assert.deepEqual(readFileSync(recoveredBackup), recoveredBefore);

    const changed = openStudyStore(targetPath);
    let changedBackup: string;
    try {
      assert(changed.update(saved.id, saved.revision, { title: saved.title, body: saved.body }, 125));
      changedBackup = changed.backupToNewFolder(join(folder, 'Changed recovery copy'));
    } finally { changed.close(); }
    const changedBefore = readFileSync(changedBackup);
    const different = verify(backup, changedBackup);
    assert.equal(different.status, 2, different.error?.message ?? different.stderr);
    assert.equal(different.stdout, '');
    assert.equal(different.stderr, 'Symind archive: Recovered SQLite note records differ.\n');

    const sidecar = `${changedBackup}-journal`;
    writeFileSync(sidecar, 'synthetic pending file');
    const unsafe = verify(backup, changedBackup);
    assert.equal(unsafe.status, 1);
    assert.equal(unsafe.stdout, '');
    assert.equal(unsafe.stderr, 'Symind archive: Could not compare two separate detached Symind SQLite backups.\n');
    assert.equal(readFileSync(sidecar, 'utf8'), 'synthetic pending file');
    assert.deepEqual(readFileSync(backup), backupBefore);
    assert.deepEqual(readFileSync(changedBackup), changedBefore);
    assert.deepEqual(readdirSync(profile), ['symind-study.sqlite']);
    assert.deepEqual(readdirSync(dirname(backup)), ['symind-study.sqlite']);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('SQLite recovery rejects other files and rolls back when a backup row is invalid', () => {
  const folder = mkdtempSync(join(tmpdir(), 'symind-reject-recovery-'));
  try {
    const source = openStudyStore(join(folder, 'primary.sqlite'));
    let backup: string;
    let first: ReturnType<typeof source.create>;
    try {
      first = source.create({ title: 'Synthetic first note', body: 'Cold archive' });
      source.create({ title: 'Second note', body: 'Synthetic' });
      backup = source.backupToNewFolder(join(folder, 'Backup'));
    } finally { source.close(); }

    const unrelatedPath = join(folder, 'unrelated.sqlite');
    const unrelated = new DatabaseSync(unrelatedPath);
    unrelated.exec('CREATE TABLE notes (id TEXT)');
    unrelated.close();

    const tamper = new DatabaseSync(backup);
    tamper.exec("UPDATE notes SET title = '' WHERE rowid = (SELECT MAX(rowid) FROM notes)");
    tamper.close();

    const target = openStudyStore(join(folder, 'new.sqlite'));
    try {
      assert.throws(() => target.restoreBackupIntoEmptyArchive(unrelatedPath), /not a supported/);
      assert.throws(() => target.restoreBackupIntoEmptyArchive(backup), /up to 160/);
      assert.equal(target.read(first.id), null);
      assert.deepEqual(target.search('cold'), []);
    } finally { target.close(); }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('archive CLI exports and recovers by explicit local paths without replacing any file', () => {
  const folder = mkdtempSync(join(tmpdir(), 'symind-archive-cli-'));
  const cli = fileURLToPath(new URL('../scripts/study-archive.mjs', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  const input = join(folder, 'primary.sqlite');
  const output = join(folder, 'Study backup');
  const exportPath = join(folder, 'symind-notes.json');
  try {
    const store = openStudyStore(input);
    const note = store.create({ title: 'Synthetic CLI note', body: 'Never print this content' });
    store.close();
    const backup = run('backup', input, output);
    assert.equal(backup.status, 0, backup.stderr);
    assert.match(backup.stdout, /Backup verified/);
    const portable = run('export', input, exportPath);
    assert.equal(portable.status, 0, portable.stderr);
    assert(!portable.stdout.includes(note.body));
    assert.equal(run('export', input, exportPath).status, 1);
    assert.equal(run('backup', input, output).status, 1);
    for (const [command, file] of [
      ['restore-json', exportPath], ['restore-sqlite', join(output, 'symind-study.sqlite')],
    ]) {
      const targetPath = join(folder, `${command}.sqlite`);
      const restored = run(command, file, targetPath);
      assert.equal(restored.status, 0, restored.stderr);
      assert.match(restored.stdout, /Restored 1 note/);
      assert.equal(run(command, file, targetPath).status, 1);
      const recovered = openStudyStore(targetPath);
      try { assert.deepEqual(recovered.read(note.id), note); }
      finally { recovered.close(); }
    }
    const invalid = join(folder, 'bad.json');
    writeFileSync(invalid, 'not a notes export');
    const failedTarget = join(folder, 'failed.sqlite');
    const rejected = run('restore-json', invalid, failedTarget);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /not a supported Symind notes export/);
    assert.equal(existsSync(failedTarget), false);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('SQLite restore CLI rebuilds a missing search index without modifying the backup or newer original', () => {
  const folder = mkdtempSync(join(tmpdir(), 'symind-rebuild-search-'));
  const cli = fileURLToPath(new URL('../scripts/study-archive.mjs', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', timeout: 10_000,
  });
  const input = join(folder, 'Current archive.sqlite');
  const target = join(folder, 'Recovered archive.sqlite');
  try {
    const current = openStudyStore(input);
    let saved: ReturnType<typeof current.create>;
    let newer: typeof saved;
    let backup: string;
    try {
      const created = current.create({ title: 'Synthetic optics', body: 'Early note' }, 100);
      saved = current.update(created.id, 1, { title: 'Synthetic optics', body: 'Recovered diffraction' }, 120);
      backup = current.backupToNewFolder(join(folder, 'Saved backup'));
      newer = current.update(created.id, 2, { title: 'Synthetic geology', body: 'Newer basalt' }, 140);
    } finally { current.close(); }

    // Simulate missing FTS entries in the disposable backup, not damaged note rows.
    const index = new DatabaseSync(backup);
    try { index.exec("INSERT INTO note_search(note_search) VALUES ('delete-all')"); }
    finally { index.close(); }
    const detached = openStudyStore(backup, { readOnly: true });
    try {
      assert.deepEqual(detached.read(saved.id), saved);
      assert.deepEqual(detached.search('diffraction'), []);
    } finally { detached.close(); }

    const before = { input: readFileSync(input), backup: readFileSync(backup) };
    const verified = run('verify-backup', backup);
    assert.equal(verified.status, 0, verified.error?.message ?? verified.stderr);
    assert.equal(verified.stdout, 'SQLite backup verified: 1 recoverable note(s). No restore was performed.\n');
    assert.equal(existsSync(target), false);
    const restored = run('restore-sqlite', backup, target);
    assert.equal(restored.status, 0, restored.error?.message ?? restored.stderr);
    assert.match(restored.stdout, /^Restored 1 note\(s\) into a new archive:/);
    const reopen = openStudyStore(target, { readOnly: true });
    try {
      assert.deepEqual(reopen.read(saved.id), saved);
      assert.deepEqual(reopen.search('diffraction').map(row => row.id), [saved.id]);
      assert.deepEqual(reopen.search('basalt'), []);
    } finally { reopen.close(); }

    const restoredBytes = readFileSync(target);
    const refused = run('restore-sqlite', backup, target);
    assert.equal(refused.status, 1, refused.error?.message);
    assert.equal(refused.stdout, '');
    assert.deepEqual(readFileSync(target), restoredBytes);

    const original = openStudyStore(input, { readOnly: true });
    try {
      assert.deepEqual(original.read(newer.id), newer);
      assert.deepEqual(original.search('basalt').map(row => row.id), [newer.id]);
    } finally { original.close(); }
    assert.deepEqual(readFileSync(input), before.input);
    assert.deepEqual(readFileSync(backup), before.backup);
    assert.deepEqual(readdirSync(folder).sort(), ['Current archive.sqlite', 'Recovered archive.sqlite', 'Saved backup']);
    assert.deepEqual(readdirSync(dirname(backup)), ['symind-study.sqlite']);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('verify-json checks portable CLI exports read-only and reports only a fixed result', () => {
  const folder = mkdtempSync(join(tmpdir(), 'symind-verify-json-'));
  const scratch = join(folder, 'temporary files');
  mkdirSync(scratch);
  const cli = fileURLToPath(new URL('../scripts/study-archive.mjs', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
    cwd: folder, encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch },
  });
  const input = join(folder, 'Local archive.sqlite');
  const empty = join(folder, 'Empty archive.sqlite');
  const good = join(folder, 'Portable notes café.json');
  const goodEmpty = join(folder, 'Portable empty.json');
  const badJson = join(folder, 'Private malformed.json');
  const duplicate = join(folder, 'Private duplicate.json');
  const invalidUtf8 = join(folder, 'Private invalid UTF-8.json');
  const oversized = join(folder, 'Private oversized.json');
  const target = join(folder, 'No recovered file.sqlite');
  try {
    const store = openStudyStore(input);
    try {
      store.create({ title: 'Synthetic private title', body: 'Synthetic private body 藻類 café' });
    } finally { store.close(); }
    openStudyStore(empty).close();
    for (const [database, file] of [[input, good], [empty, goodEmpty]]) {
      const exported = run('export', database, file);
      assert.equal(exported.status, 0, exported.error?.message);
    }
    const document = JSON.parse(readFileSync(good, 'utf8'));
    assert.equal(document.notes.length, 1);
    const note = document.notes[0];
    writeFileSync(badJson, '{"private":"Synthetic invalid content"');
    writeFileSync(duplicate, JSON.stringify({ ...document, notes: [note, { ...note, id: note.id.toUpperCase() }] }));
    writeFileSync(invalidUtf8, Buffer.concat([Buffer.from('{"invalid":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')]));
    writeFileSync(oversized, '');
    truncateSync(oversized, 16 * 1024 * 1024 + 1);
    const link = join(folder, 'Portable symlink.json');
    if (process.platform !== 'win32') symlinkSync(good, link);
    const stable = [input, empty, good, goodEmpty, badJson, duplicate, invalidUtf8];
    const bytes = stable.map(file => readFileSync(file));
    const tree = readdirSync(folder).sort();

    for (const file of [good, goodEmpty]) {
      const verified = run('verify-json', file);
      assert.equal(verified.status, 0, verified.error?.message);
      assert.equal(verified.stdout, 'Portable Symind notes export verified. No restore was performed.\n');
      assert.equal(verified.stderr, '');
    }

    const reject = (...args: string[]) => {
      const refused = run('verify-json', ...args);
      assert.equal(refused.status, 1, refused.error?.message);
      assert.equal(refused.stdout, '');
      assert.equal(refused.stderr, 'Symind archive: Could not verify a portable Symind notes export.\n');
    };
    for (const path of [badJson, duplicate, invalidUtf8, oversized, input, folder, 'Portable empty.json',
      join(folder, 'Missing.json'), 'https://portable-fixture.invalid/notes.json']) reject(path);
    reject();
    reject(good, target);
    if (process.platform === 'win32') {
      // Local shapes only: never direct the fixture at a real UNC/SMB endpoint.
      assert.match(good, /^[A-Za-z]:[\\/]/);
      reject(good.slice(2)); // Root-relative path to the synthetic file.
      reject(good.slice(0, 2) + 'Portable empty.json'); // Drive-relative in our scratch cwd.
      reject(good + ':synthetic-stream'); // Windows alternate data stream.
    } else {
      reject(link);
      reject('C:synthetic-relative.json');
    }
    assert.equal(existsSync(target), false);
    assert.deepEqual(readdirSync(folder).sort(), tree);
    assert.deepEqual(readdirSync(scratch), []);
    assert.deepEqual(stable.map(file => readFileSync(file)), bytes);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});


test('portable comparison reports directional counts and recovery verification requires equivalent records', () => {
  for (const name of ['compare-json', 'verify-recovery-json']) {
    assert.equal(isArchiveCommand(name), false, 'The desktop bridge does not accept CLI-only commands.');
  }
  const root = mkdtempSync(join(tmpdir(), 'symind-compare-json-'));
  const scratch = join(root, 'temporary comparison files');
  const archive = join(root, 'Synthetic original archive.sqlite');
  const older = join(root, 'Private older café.json');
  const newer = join(root, 'Private newer 日本語.json');
  const reordered = join(root, 'Private reordered older.json');
  const empty = join(root, 'Private empty export.json');
  const altered = join(root, 'Private altered same-count export.json');
  const trial = join(root, 'Synthetic trial recovery.sqlite');
  const trialExport = join(root, 'Private trial recovery export.json');
  const malformed = join(root, 'Private malformed export.json');
  const duplicate = join(root, 'Private duplicate identity.json');
  const link = join(root, 'Private linked export.json');
  const cli = fileURLToPath(new URL('../scripts/study-archive.mjs', import.meta.url));
  const runCommand = (command: string, ...args: string[]) => spawnSync(process.execPath, [cli, command, ...args], {
    cwd: root, encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch },
  });
  const run = (...args: string[]) => runCommand('compare-json', ...args);
  const verify = (...args: string[]) => runCommand('verify-recovery-json', ...args);
  try {
    mkdirSync(scratch);
    const store = openStudyStore(archive);
    try {
      writeFileSync(empty, store.exportNotes(1));
      store.create({ title: 'Synthetic retained title', body: 'Private retained text' }, 10);
      const change = store.create({ title: 'Synthetic changing title', body: 'Private prior revision' }, 11);
      const remove = store.create({ title: 'Synthetic removed title', body: 'Private absent text' }, 12);
      writeFileSync(older, store.exportNotes(20));
      assert.ok(store.update(change.id, change.revision, { title: change.title, body: 'Private changed revision' }, 21));
      assert.equal(store.remove(remove.id, remove.revision), true);
      store.create({ title: 'Synthetic first new title', body: 'Private new text' }, 22);
      store.create({ title: 'Synthetic second new title', body: 'Private new text' }, 23);
      writeFileSync(newer, store.exportNotes(30));
    } finally { store.close(); }
    const file = JSON.parse(readFileSync(older, 'utf8'));
    const reorderedNotes = file.notes.toReversed();
    writeFileSync(reordered, JSON.stringify({ ...file, exportedAt: 900, notes: reorderedNotes }));
    writeFileSync(altered, JSON.stringify({
      ...file, notes: [{ ...file.notes[0], body: 'Private same-count alteration' }, ...file.notes.slice(1)],
    }));
    assert.equal(runCommand('restore-json', older, trial).status, 0);
    assert.equal(runCommand('export', trial, trialExport).status, 0);
    writeFileSync(malformed, '{"private":"Synthetic invalid content"');
    writeFileSync(duplicate, JSON.stringify({ ...file, notes: [...file.notes, { ...file.notes[0], id: file.notes[0].id.toUpperCase() }] }));
    if (process.platform !== 'win32') symlinkSync(newer, link);
    const files = [archive, older, newer, reordered, empty, altered, trial, trialExport, malformed, duplicate];
    const bytes = files.map(file => readFileSync(file));
    const before = readdirSync(root).sort();
    const count = (first: string, second: string, expected: string) => {
      const result = run(first, second);
      assert.equal(result.status, 0, result.error?.message);
      assert.equal(result.stderr, '');
      assert.equal(result.stdout, 'Portable notes compared. ' + expected + ' No files changed.\n');
    };
    count(older, newer, 'Added: 2; removed: 1; changed: 1; unchanged: 1.');
    count(newer, older, 'Added: 1; removed: 2; changed: 1; unchanged: 1.');
    count(older, reordered, 'Added: 0; removed: 0; changed: 0; unchanged: 3.');
    count(empty, older, 'Added: 3; removed: 0; changed: 0; unchanged: 0.');
    for (const match of [trialExport, reordered, older]) {
      const result = verify(older, match);
      assert.equal(result.status, 0, result.error?.message);
      assert.equal(result.stderr, '');
      assert.equal(result.stdout, 'Recovered note records match. Verified 3 note(s). No files changed.\n');
    }
    const emptyMatch = verify(empty, empty);
    assert.equal(emptyMatch.status, 0, emptyMatch.error?.message);
    assert.equal(emptyMatch.stderr, '');
    assert.equal(emptyMatch.stdout, 'Recovered note records match. Verified 0 note(s). No files changed.\n');
    for (const [first, second] of [[older, altered], [older, newer], [older, empty], [empty, older]]) {
      const result = verify(first, second);
      assert.equal(result.status, 2, result.error?.message);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, 'Symind archive: Recovered note records differ. Use compare-json for counts.\n');
    }
    const refuse = (...args: string[]) => {
      const result = run(...args);
      assert.equal(result.status, 1, result.error?.message);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, 'Symind archive: Could not compare portable Symind notes exports.\n');
    };
    for (const invalid of [malformed, duplicate, archive, root, 'Private newer 日本語.json']) {
      refuse(older, invalid);
      refuse(invalid, newer);
    }
    refuse(older);
    refuse(older, newer, archive);
    for (const args of [[older], [older, newer, archive], [older, malformed], [duplicate, newer], [older, archive],
      [older, 'Private newer 日本語.json'], [older, process.platform === 'win32' ? newer + ':synthetic-stream' : link]]) {
      const result = verify(...args);
      assert.equal(result.status, 1, result.error?.message);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, 'Symind archive: Could not verify portable Symind recovery exports.\n');
    }
    if (process.platform === 'win32') {
      refuse(older, newer + ':synthetic-stream');
      refuse(older, newer.slice(2)); // An absolute local drive path, not a root-relative path.
    } else refuse(older, link);
    assert.deepEqual(files.map(file => readFileSync(file)), bytes);
    assert.deepEqual(readdirSync(scratch), []);
    assert.deepEqual(readdirSync(root).sort(), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('verify-backup checks only an exact detached SQLite archive and never writes source, destination or temporary files', () => {
  const root = mkdtempSync(join(tmpdir(), 'symind-verify-backup-'));
  const emptyTemp = join(root, 'empty-temp');
  mkdirSync(emptyTemp);
  const cli = fileURLToPath(new URL('../scripts/study-archive.mjs', import.meta.url));
  const invoke = (...args: string[]) => spawnSync(process.execPath, [cli, 'verify-backup', ...args], {
    encoding: 'utf8', env: { ...process.env, TMPDIR: emptyTemp, TMP: emptyTemp, TEMP: emptyTemp },
  });
  const knownFailure = (file: string) => {
    const result = invoke(file);
    assert.equal(result.status, 1, result.error?.message);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'Symind archive: Could not verify a detached Symind SQLite backup.\n');
    assert.deepEqual(readdirSync(emptyTemp), []);
  };
  try {
    const privateMarker = 'Synthetic private raw body never print';
    const source = openStudyStore(join(root, 'Archive source.sqlite'));
    let primary: string;
    let empty: string;
    try {
      empty = source.backupToNewFolder(join(root, 'Empty copy'));
      source.create({ title: 'Synthetic private raw title', body: privateMarker });
      primary = source.backupToNewFolder(join(root, 'Checked copy'));
    } finally { source.close(); }
    const oddFile = join(root, process.platform === 'win32' ? 'Detached %# backup.sqlite' : 'Detached ?%# backup.sqlite');
    copyFileSync(primary, oddFile);
    for (const [file, count] of [[oddFile, 1], [empty, 0]] as const) {
      const original = readFileSync(file);
      const rootTree = readdirSync(root).sort();
      const subTree = readdirSync(dirname(file)).sort();
      const result = invoke(file);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
      assert.equal(result.stdout, 'SQLite backup verified: ' + count + ' recoverable note(s). No restore was performed.\n');
      assert.deepEqual(readFileSync(file), original);
      assert.deepEqual(readdirSync(root).sort(), rootTree);
      assert.deepEqual(readdirSync(dirname(file)).sort(), subTree);
      assert.deepEqual(readdirSync(emptyTemp), []);
    }
    const unexpected = join(root, 'must-not-exist.sqlite');
    const extra = invoke(oddFile, unexpected);
    assert.equal(extra.status, 1);
    assert.equal(extra.stdout, '');
    assert.equal(existsSync(unexpected), false);
    knownFailure('relative.sqlite');

    const original = readFileSync(oddFile);
    for (const suffix of ['-journal', '-wal', '-shm']) {
      const sidecar = oddFile + suffix;
      writeFileSync(sidecar, 'synthetic sidecar');
      const rootTree = readdirSync(root).sort();
      knownFailure(oddFile);
      assert.deepEqual(readdirSync(root).sort(), rootTree);
      assert.equal(readFileSync(sidecar, 'utf8'), 'synthetic sidecar');
      rmSync(sidecar);
    }
    assert.deepEqual(readFileSync(oddFile), original);
    const linked = join(root, 'hard-linked.sqlite');
    linkSync(oddFile, linked);
    knownFailure(linked);
    rmSync(linked);
    if (process.platform !== 'win32') {
      symlinkSync(oddFile, linked);
      knownFailure(linked);
      rmSync(linked);
    }
    const oversized = join(root, 'oversized.sqlite');
    copyFileSync(oddFile, oversized);
    truncateSync(oversized, 512 * 1024 * 1024 + 1);
    knownFailure(oversized);
    const badHeader = join(root, 'bad-header.sqlite');
    writeFileSync(badHeader, Buffer.alloc(100, 0x41));
    knownFailure(badHeader);
    const walHeader = join(root, 'unexpected-wal.sqlite');
    const withWal = Buffer.from(original);
    withWal[18] = 2;
    withWal[19] = 2;
    writeFileSync(walHeader, withWal);
    knownFailure(walHeader);
    assert.deepEqual(readFileSync(walHeader), withWal);
    const other = join(root, 'unrelated.sqlite');
    const unrelated = new DatabaseSync(other);
    try { unrelated.exec('CREATE TABLE other (value TEXT)'); }
    finally { unrelated.close(); }
    knownFailure(other);
    const broken = new DatabaseSync(oddFile);
    try { broken.prepare('UPDATE notes SET title = ?').run('x'.repeat(161)); }
    finally { broken.close(); }
    const invalid = readFileSync(oddFile);
    knownFailure(oddFile);
    assert.deepEqual(readFileSync(oddFile), invalid);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the default archive path follows per-user data instead of Windows package paths', () => {
  const windows = (LOCALAPPDATA: string) => desktopArchivePath({ platform: 'win32', env: { LOCALAPPDATA } });
  assert.equal(windows('C:/Users/Student/AppData/Local'), ['C:', 'Users', 'Student', 'AppData', 'Local', 'Symind', 'symind-study.sqlite'].join('\\'));
  assert.throws(() => windows('relative'), /local drive/);
  assert.throws(() => windows('\\\\server\\roaming'), /local drive/);
  assert.throws(() => desktopArchivePath({ platform: 'darwin', env: {} }), /only configured/);
});

test('renamed AppImages keep the same on-disk archive, including note and search', { skip: process.platform !== 'linux' }, () => {
  const parent = mkdtempSync(join(tmpdir(), 'symind-versioned-path-'));
  const archivePath = (version: string, appImage: boolean) => {
    const executable = join(parent, `Symind-${version}.AppImage`);
    return desktopArchivePath({
      platform: 'linux', accountHome: parent,
      env: appImage ? { APPIMAGE: executable, HOME: `${executable}.home`, XDG_DATA_HOME: `${executable}.home/redirect` } : {},
    });
  };
  try {
    const one = archivePath('1.0.0', true);
    const two = archivePath('2.0.0', true);
    assert.equal(one, two);
    assert.equal(two, archivePath('2.0.0', false));
    mkdirSync(dirname(one), { recursive: true });
    const before = openStudyStore(one);
    const note = before.create({ title: 'Synthetic launch check', body: 'Versioned continuity' });
    before.close();
    const after = openStudyStore(two);
    try {
      assert.deepEqual(after.read(note.id), note);
      assert.equal(after.search('continuity')[0]?.id, note.id);
    } finally { after.close(); }
  } finally { rmSync(parent, { recursive: true, force: true }); }
});

test('Linux respects a valid XDG data directory and ignores relative or mounted data directories', () => {
  const archive = (XDG_DATA_HOME: string) => desktopArchivePath({
    platform: 'linux', accountHome: '/home/test', env: { XDG_DATA_HOME, APPDIR: '/tmp/mount-v2' },
  });
  assert.equal(archive('/media/local-data'), '/media/local-data/symind/symind-study.sqlite');
  assert.equal(archive('relative'), '/home/test/.local/share/symind/symind-study.sqlite');
  assert.equal(archive('/tmp/mount-v2/share'), '/home/test/.local/share/symind/symind-study.sqlite');
  assert.equal(archive('/tmp/mount-v22/share'), '/tmp/mount-v22/share/symind/symind-study.sqlite');
});

test('Japanese search finds short kana and kanji inside sentences while keeping word search', () => {
  const folder = mkdtempSync(join(tmpdir(), 'symind-local-japanese-'));
  try {
    const path = join(folder, 'search.sqlite');
    const writer = openStudyStore(path);
    let sentence: ReturnType<typeof writer.create>;
    let titleHit: ReturnType<typeof writer.create>;
    try {
      sentence = writer.create({ title: 'Café notes', body: 'わたしは日本語を勉強します。ねこがいます。' }, 20);
      titleHit = writer.create({ title: '日本語の練習', body: 'キーワードのテスト' }, 10);
    } finally { writer.close(); }

    const reader = openStudyStore(path);
    try {
      assert.deepEqual(reader.search(' 日本語 ').map(row => row.id), [titleHit.id, sentence.id]);
      assert.deepEqual(reader.search('ねこ').map(row => row.id), [sentence.id]);
      assert.deepEqual(reader.search('キーワード').map(row => row.id), [titleHit.id]);
      assert.deepEqual(reader.search('いぬ'), []);
      assert.deepEqual(reader.search('cafe').map(row => row.id), [sentence.id]);
      const updated = reader.update(sentence.id, 1, { title: 'Café notes', body: 'いぬがいます。' }, 30);
      assert.equal(updated.revision, 2);
      assert.deepEqual(reader.search('ねこ'), []);
      assert.deepEqual(reader.search('いぬ').map(row => row.id), [sentence.id]);
    } finally { reader.close(); }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('desktop archive actions use trusted file selections and redact failures', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'symind-archive-actions-'));
  const primary = join(folder, 'primary.sqlite');
  const json = join(folder, 'offline-notes.json');
  const recovery = join(folder, 'separate archive.sqlite');
  try {
    const original = openStudyStore(primary);
    const note = original.create({ title: 'Synthetic desktop note', body: 'One two three' });
    original.close();
    let destination: string | null = null;
    let source: string | null = null;
    let selectedDestinations = 0;
    let unlocked = () => {};
    let pickerDelay: Promise<void> | undefined;
    const invoke = createArchiveActions({
      archivePath: primary,
      chooseSource: () => source,
      chooseDestination: async () => {
        selectedDestinations++;
        await pickerDelay;
        return destination;
      },
      runOnStorage: async (command: string, input: string, output: string) => archiveFileOperation(command, input, output),
    });
    assert.deepEqual(await invoke('invalid'), { status: 'unsupported' });
    assert.deepEqual(await invoke('restore-sqlite'), { status: 'cancelled' });
    assert.equal(selectedDestinations, 0);
    assert.deepEqual(await invoke('export'), { status: 'cancelled' });
    assert(!existsSync(json));
    pickerDelay = new Promise(resolve => { unlocked = resolve; });
    destination = json;
    const running = invoke('export');
    assert.deepEqual(await invoke('backup'), { status: 'busy' });
    unlocked();
    assert.deepEqual(await running, { status: 'complete' });
    assert.deepEqual(await invoke('export'), { status: 'destination_exists' });
    source = join(folder, 'missing.json');
    destination = recovery;
    assert.deepEqual(await invoke('restore-json'), { status: 'failed' });
    assert(!existsSync(recovery));
    source = json;
    assert.deepEqual(await invoke('restore-json'), { status: 'complete', count: 1 });
    const restored = openStudyStore(recovery);
    try { assert.deepEqual(restored.read(note.id), note); }
    finally { restored.close(); }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
