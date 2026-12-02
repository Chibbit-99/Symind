import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const applicationId = 0x53594d44; // SYMD; distinct from the Worker D1 database.
const schemaVersion = 1;
const maxNoteBytes = 64 * 1024;
const noteId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function migrate(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const id = db.prepare('PRAGMA application_id').get().application_id;
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (id === 0 && version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
      db.exec(`
        CREATE TABLE notes (
          rowid INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1,
          CHECK (revision > 0 AND updated_at >= created_at)
        ) STRICT;

        CREATE VIRTUAL TABLE note_search USING fts5(
          title, body, content = 'notes', content_rowid = 'rowid',
          tokenize = 'unicode61 remove_diacritics 2'
        );
        CREATE TRIGGER note_index_insert AFTER INSERT ON notes BEGIN
          INSERT INTO note_search(rowid, title, body) VALUES (new.rowid, new.title, new.body);
        END;
        CREATE TRIGGER note_index_update AFTER UPDATE OF title, body ON notes BEGIN
          INSERT INTO note_search(note_search, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
          INSERT INTO note_search(rowid, title, body) VALUES (new.rowid, new.title, new.body);
        END;
        CREATE TRIGGER note_index_delete AFTER DELETE ON notes BEGIN
          INSERT INTO note_search(note_search, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
        END;

        PRAGMA application_id = ${applicationId};
        PRAGMA user_version = 1;
      `);
    } else if (id !== applicationId || version !== schemaVersion) {
      throw new Error('This is not a supported Symind study database.');
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function noteContent(input) {
  if (!input || typeof input.title !== 'string' || typeof input.body !== 'string') {
    throw new Error('A title and note text are required.');
  }
  const title = input.title.trim();
  if (!title || title.length > 160 || /\p{Cc}/u.test(title) ||
    input.body.length > maxNoteBytes || input.body.includes('\0') || Buffer.byteLength(input.body, 'utf8') > maxNoteBytes) {
    throw new Error('Use a title of up to 160 characters and note text of up to 64 KiB.');
  }
  return { title, body: input.body };
}

function validId(id) {
  if (typeof id !== 'string' || !noteId.test(id)) throw new Error('Invalid note ID.');
  return id;
}

function timestamp(now) {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid note timestamp.');
  return now;
}

// The caller selects the private device-local path. This module has no network,
// cloud credentials, import-from-D1 path, or file-backed archive in the Worker.
export function openStudyStore(filename) {
  if (typeof filename !== 'string' || !isAbsolute(filename)) {
    throw new Error('An absolute path in a private local directory is required.');
  }
  const db = new DatabaseSync(filename);
  try {
    db.exec('PRAGMA busy_timeout = 3000');
    migrate(db);
    return studyStore(db);
  } catch (error) { db.close(); throw error; }
}

function backupStudyStore(db, folder) {
  if (typeof folder !== 'string' || !isAbsolute(folder)) {
    throw new Error('Select a new absolute backup folder inside a private local directory.');
  }
  const draft = join(folder, 'symind-study.sqlite.partial');
  const result = join(folder, 'symind-study.sqlite');
  // Reserve a fresh folder; a backup never overwrites an existing archive.
  mkdirSync(folder, { mode: 0o700 });
  try {
    db.prepare('VACUUM main INTO ?').run(draft);
    const copied = new DatabaseSync(draft, { readOnly: true });
    try {
      if (copied.prepare('PRAGMA application_id').get().application_id !== applicationId ||
          copied.prepare('PRAGMA user_version').get().user_version !== schemaVersion ||
          copied.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok') {
        throw new Error('Symind could not verify the backup.');
      }
    } finally { copied.close(); }
    const fd = openSync(draft, 'r+');
    try { fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(draft, result);
    return result;
  } catch (error) {
    // Only clean up the draft and the empty folder reserved by this call.
    try { unlinkSync(draft); } catch { /* Keep the original error. */ }
    try { rmdirSync(folder); } catch { /* Keep the original error. */ }
    throw error;
  }
}

function studyStore(db) {
  const get = db.prepare('SELECT id, title, body, created_at AS createdAt, updated_at AS updatedAt, revision FROM notes WHERE id = ?');
  const insert = db.prepare('INSERT INTO notes (id, title, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
  const revise = db.prepare(`
    UPDATE notes SET title = ?, body = ?, updated_at = MAX(updated_at, ?), revision = revision + 1
    WHERE id = ? AND revision = ?
    RETURNING id, title, body, created_at AS createdAt, updated_at AS updatedAt, revision
  `);
  const remove = db.prepare('DELETE FROM notes WHERE id = ? AND revision = ?');
  const search = db.prepare(`
    SELECT n.id, n.title, n.updated_at AS updatedAt FROM note_search
    JOIN notes n ON n.rowid = note_search.rowid
    WHERE note_search MATCH ? ORDER BY rank, n.updated_at DESC, n.id LIMIT 30
  `);

  const read = id => {
    const row = get.get(validId(id));
    return row ? { ...row } : null;
  };
  return {
    create(input, now = Date.now()) {
      const { title, body } = noteContent(input);
      const at = timestamp(now);
      const id = randomUUID();
      insert.run(id, title, body, at, at);
      return { id, title, body, createdAt: at, updatedAt: at, revision: 1 };
    },
    read,
    update(id, revision, input, now = Date.now()) {
      if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('Invalid note revision.');
      const { title, body } = noteContent(input);
      const at = timestamp(now);
      const row = revise.get(title, body, at, validId(id), revision);
      return row ? { ...row } : null;
    },
    remove(id, revision) {
      if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('Invalid note revision.');
      return remove.run(validId(id), revision).changes === 1;
    },
    search(query) {
      if (typeof query !== 'string' || query.length > 160) throw new Error('Use a search of up to 160 characters.');
      const terms = query.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [];
      if (terms.length > 12) throw new Error('Search up to 12 words at a time.');
      // FTS operators are never taken from user text; each token is literal.
      return terms.length ? search.all(terms.map(term => `"${term}"`).join(' AND ')).map(row => ({ ...row })) : [];
    },
    backupToNewFolder: folder => backupStudyStore(db, folder),
    close: () => db.close(),
  };
}
