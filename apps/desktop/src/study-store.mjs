import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const applicationId = 0x53594d44; // SYMD; distinct from the Worker D1 database.
const schemaVersion = 1;
const maxNoteBytes = 64 * 1024;
export const MAX_NOTES_EXPORT_BYTES = 16 * 1024 * 1024;
const maxExportNotes = 5_000;
const maxVerifiedBackupBytes = 512 * 1024 * 1024;
const maxVerifiedBackupNotes = 25_000;
const sqliteHeader = Buffer.from('SQLite format 3\0');
const notesFormat = 'symind-notes';
export const NOTE_PAGE_SIZE = 30;
const notesFormatVersion = 1;
const noteId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// For unsegmented Japanese text, the word index alone misses short literal
// terms inside sentences. Keep this mode narrow and never pass it to FTS.
const japaneseTerm = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}][\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{M}ー]{1,39}$/u;

function supportedSchema(db) {
  return db.prepare('PRAGMA application_id').get().application_id === applicationId &&
    db.prepare('PRAGMA user_version').get().user_version === schemaVersion;
}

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

// Returns undefined for invalid input and null for the first page.
export function parseNotePageCursor(input) {
  if (input === null) return null;
  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype ||
      Object.keys(input).length !== 3 ||
      !['direction', 'updatedAt', 'id'].every(key => Object.hasOwn(input, key)) ||
      (input.direction !== 'older' && input.direction !== 'newer') ||
      !Number.isSafeInteger(input.updatedAt) || input.updatedAt < 0 ||
      typeof input.id !== 'string' || input.id.length !== 36 || !noteId.test(input.id)) return undefined;
  return { direction: input.direction, updatedAt: input.updatedAt, id: input.id };
}

// Dates are converted to half-open device-local days by the preview. The
// storage host enforces a short, safe interval independently of the renderer.
export function parseNoteDayRange(input) {
  const day = 86_400_000;
  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype ||
      Object.keys(input).length !== 2 || !Object.hasOwn(input, 'start') || !Object.hasOwn(input, 'end') ||
      !Number.isSafeInteger(input.start) || !Number.isSafeInteger(input.end) ||
      input.start < 0 || input.end > 253_402_300_800_000 ||
      input.end - input.start < day / 2 || input.end - input.start >= day * 2) return undefined;
  return { start: input.start, end: input.end };
}

export const cursorInNoteDay = (cursor, range) =>
  cursor === null || (cursor.updatedAt >= range.start && cursor.updatedAt < range.end);

// The caller selects the private device-local path. This module has no network,
// cloud credentials, import-from-D1 path, or file-backed archive in the Worker.
export function openStudyStore(filename, { readOnly = false } = {}) {
  if (typeof filename !== 'string' || !isAbsolute(filename)) {
    throw new Error('An absolute path in a private local directory is required.');
  }
  const db = new DatabaseSync(filename, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout = 3000');
    if (readOnly) {
      if (!supportedSchema(db)) throw new Error('This is not a supported Symind study database.');
    } else migrate(db);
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

function exportNotes(rows, now) {
  const prefix = `${JSON.stringify({
    format: notesFormat, version: notesFormatVersion, exportedAt: timestamp(now),
  }).slice(0, -1)},"notes":[`;
  let bytes = Buffer.byteLength(prefix) + 2; // Closing array and object.
  const parts = [];
  for (const row of rows) {
    if (parts.length >= maxExportNotes) throw new Error('Too many notes for a portable export. Use a SQLite backup.');
    const part = JSON.stringify(row);
    bytes += Buffer.byteLength(part, 'utf8') + (parts.length ? 1 : 0);
    if (bytes > MAX_NOTES_EXPORT_BYTES) throw new Error('The portable notes export exceeds 16 MiB. Use a SQLite backup.');
    parts.push(part);
  }
  return `${prefix}${parts.join(',')}]}`;
}

function archiveNote(note) {
  const { title, body } = noteContent(note);
  const id = validId(note.id);
  const createdAt = timestamp(note.createdAt);
  const updatedAt = timestamp(note.updatedAt);
  const revision = note.revision;
  if (Object.keys(note).length !== 6 || title !== note.title ||
      updatedAt < createdAt || !Number.isSafeInteger(revision) || revision < 1) {
    throw new Error('Invalid note in archive.');
  }
  return { id, title, body, createdAt, updatedAt, revision };
}

function withBackupNotes(file, expectedSql, apply, location = file) {
  if (typeof file !== 'string' || !isAbsolute(file) || !lstatSync(file).isFile()) {
    throw new Error('Select a local Symind SQLite backup file.');
  }
  const source = new DatabaseSync(location, { readOnly: true });
  try {
    if (location !== file) source.exec('PRAGMA temp_store = MEMORY');
    // Recover data only. Never copy schema, triggers, or index tables from
    // an input file. The new, known local schema rebuilds search itself.
    source.exec('PRAGMA trusted_schema = OFF; BEGIN');
    const table = source.prepare("SELECT sql FROM sqlite_schema WHERE name = 'notes' AND type = 'table'").get();
    if (source.prepare('PRAGMA application_id').get().application_id !== applicationId ||
        source.prepare('PRAGMA user_version').get().user_version !== schemaVersion ||
        table?.sql !== expectedSql ||
        source.prepare("PRAGMA quick_check('notes')").get().quick_check !== 'ok') {
      throw new Error('This is not a supported Symind SQLite backup.');
    }
    const notes = source.prepare(`
      SELECT CASE WHEN length(id) = 36 THEN id END AS id,
        CASE WHEN length(title) <= 160 THEN title END AS title,
        CASE WHEN length(CAST(body AS BLOB)) <= ? THEN body END AS body,
        created_at AS createdAt, updated_at AS updatedAt, revision
      FROM main.notes ORDER BY rowid
    `);
    return apply(notes.iterate(maxNoteBytes));
  } finally { source.close(); }
}

function noBackupSidecars(file) {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    try { lstatSync(file + suffix); }
    catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    throw new Error('Unexpected SQLite sidecar.');
  }
}

function sameBackupFile(current, original) {
  return current.isFile() && current.nlink === original.nlink && current.dev === original.dev && current.ino === original.ino &&
    current.size === original.size && (current.mtimeNs ?? current.mtimeMs) === (original.mtimeNs ?? original.mtimeMs) &&
    (current.ctimeNs ?? current.ctimeMs) === (original.ctimeNs ?? original.ctimeMs);
}

function canonicalNotesSql() {
  const canonical = new DatabaseSync(':memory:');
  try {
    migrate(canonical);
    const sql = canonical.prepare("SELECT sql FROM sqlite_schema WHERE name = 'notes' AND type = 'table'").get()?.sql;
    if (typeof sql !== 'string') throw new Error('Could not determine the canonical notes schema.');
    return sql;
  } finally { canonical.close(); }
}

// Detached backup check only. Never use immutable mode for an active archive or restore.
export function verifyStudyBackup(file, expectedIdentity = undefined) {
  try {
    if (typeof file !== 'string' || !isAbsolute(file) ||
      (process.platform === 'win32' && (!/^[A-Za-z]:[\\/]/.test(file) || file.slice(2).includes(':')))) {
      throw new Error('Expected a private absolute local file.');
    }
    const statOptions = expectedIdentity === undefined ? undefined : { bigint: true };
    const original = lstatSync(file, statOptions);
    if (expectedIdentity !== undefined &&
      (typeof original.dev !== 'bigint' || typeof original.ino !== 'bigint' ||
        original.dev <= 0n || original.ino <= 0n || original.dev !== expectedIdentity.dev || original.ino !== expectedIdentity.ino)) {
      throw new Error('The selected backup identity changed.');
    }
    if (!original.isFile() || original.nlink !== (statOptions ? 1n : 1) ||
      original.size < 100 || original.size > maxVerifiedBackupBytes) {
      throw new Error('Unsupported backup size or file type.');
    }
    noBackupSidecars(file);
    const uri = pathToFileURL(file);
    if (uri.hostname) throw new Error('Expected a local file.');
    uri.searchParams.set('mode', 'ro');
    uri.searchParams.set('immutable', '1');
    const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 :
      ((constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)));
    const fd = openSync(file, flags);
    try {
      const header = Buffer.alloc(100);
      if (!sameBackupFile(fstatSync(fd, statOptions), original) || readSync(fd, header, 0, header.length, 0) !== header.length ||
        !header.subarray(0, sqliteHeader.length).equals(sqliteHeader) || header[18] !== 1 || header[19] !== 1) {
        throw new Error('Expected a detached SQLite backup in rollback journal format.');
      }
      const count = withBackupNotes(file, canonicalNotesSql(), rows => {
        let notes = 0;
        for (const row of rows) {
          if (++notes > maxVerifiedBackupNotes) throw new Error('Backup exceeds the verification note limit.');
          archiveNote(row);
        }
        return notes;
      }, uri);
      noBackupSidecars(file);
      if (!sameBackupFile(fstatSync(fd, statOptions), original) || !sameBackupFile(lstatSync(file, statOptions), original)) {
        throw new Error('Backup changed during verification.');
      }
      return count;
    } finally { closeSync(fd); }
  } catch {
    throw new Error('Could not verify a detached Symind SQLite backup.');
  }
}

function readNotesExport(text) {
  if (typeof text !== 'string' || text.length > MAX_NOTES_EXPORT_BYTES || Buffer.byteLength(text, 'utf8') > MAX_NOTES_EXPORT_BYTES) {
    throw new Error('Choose a portable notes export under 16 MiB.');
  }
  try {
    const data = JSON.parse(text);
    if (!data || data.format !== notesFormat || data.version !== notesFormatVersion ||
        Object.keys(data).length !== 4 || !Array.isArray(data.notes) || data.notes.length > maxExportNotes) {
      throw new Error();
    }
    timestamp(data.exportedAt);
    const seen = new Set();
    return data.notes.map(value => {
      const note = archiveNote(value);
      const identity = note.id.toLowerCase();
      if (seen.has(identity)) throw new Error();
      seen.add(identity);
      return note;
    });
  } catch {
    throw new Error('This is not a supported Symind notes export.');
  }
}

// Reuse the recovery decoder without opening an output database.
export function validateNotesExport(text) {
  readNotesExport(text);
}

function studyStore(db) {
  const get = db.prepare('SELECT id, title, body, created_at AS createdAt, updated_at AS updatedAt, revision FROM notes WHERE id = ?');
  const portableRows = db.prepare(`
    SELECT id, title, body, created_at AS createdAt, updated_at AS updatedAt, revision
    FROM notes ORDER BY id LIMIT ?
  `);
  const existing = db.prepare('SELECT 1 FROM notes LIMIT 1');
  const restoreNote = db.prepare('INSERT INTO notes (id, title, body, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?)');
  const insert = db.prepare('INSERT INTO notes (id, title, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
  const revise = db.prepare(`
    UPDATE notes SET title = ?, body = ?, updated_at = MAX(updated_at, ?), revision = revision + 1
    WHERE id = ? AND revision = ?
    RETURNING id, title, body, created_at AS createdAt, updated_at AS updatedAt, revision
  `);
  const remove = db.prepare('DELETE FROM notes WHERE id = ? AND revision = ?');
  const recent = db.prepare(`
    SELECT id, title, updated_at AS updatedAt FROM notes ORDER BY updated_at DESC, rowid DESC LIMIT 30
  `);
  const pageStart = db.prepare(`
    SELECT id, title, updated_at AS updatedAt FROM notes ORDER BY updated_at DESC, id DESC LIMIT ?
  `);
  const pageOlder = db.prepare(`
    SELECT id, title, updated_at AS updatedAt FROM notes
    WHERE (updated_at, id) < (?, ?) ORDER BY updated_at DESC, id DESC LIMIT ?
  `);
  const pageNewer = db.prepare(`
    SELECT id, title, updated_at AS updatedAt FROM notes
    WHERE (updated_at, id) > (?, ?) ORDER BY updated_at ASC, id ASC LIMIT ?
  `);
  const dayStart = db.prepare(`
    SELECT id, title, updated_at AS updatedAt FROM notes
    WHERE updated_at >= ? AND updated_at < ? ORDER BY updated_at DESC, id DESC LIMIT ?
  `);
  const dayOlder = db.prepare(`
    SELECT id, title, updated_at AS updatedAt FROM notes
    WHERE updated_at >= ? AND updated_at < ? AND (updated_at, id) < (?, ?)
    ORDER BY updated_at DESC, id DESC LIMIT ?
  `);
  const dayNewer = db.prepare(`
    SELECT id, title, updated_at AS updatedAt FROM notes
    WHERE updated_at >= ? AND updated_at < ? AND (updated_at, id) > (?, ?)
    ORDER BY updated_at ASC, id ASC LIMIT ?
  `);
  const search = db.prepare(`
    SELECT n.id, n.title, n.updated_at AS updatedAt FROM note_search
    JOIN notes n ON n.rowid = note_search.rowid
    WHERE note_search MATCH ? ORDER BY rank, n.updated_at DESC, n.id LIMIT 30
  `);

  const japaneseSearch = db.prepare(`
    SELECT id, title, updated_at AS updatedAt FROM notes
    WHERE instr(title, :term) > 0 OR instr(body, :term) > 0
    ORDER BY instr(title, :term) > 0 DESC, updated_at DESC, id LIMIT 30
  `);
  const searchEditedDay = db.prepare(`
    SELECT n.id, n.title, n.updated_at AS updatedAt FROM note_search
    JOIN notes n ON n.rowid = note_search.rowid
    WHERE note_search MATCH ? AND n.updated_at >= ? AND n.updated_at < ?
    ORDER BY rank, n.updated_at DESC, n.id LIMIT 30
  `);
  const japaneseSearchEditedDay = db.prepare(`
    SELECT id, title, updated_at AS updatedAt FROM notes
    WHERE updated_at >= :start AND updated_at < :end AND (instr(title, :term) > 0 OR instr(body, :term) > 0)
    ORDER BY instr(title, :term) > 0 DESC, updated_at DESC, id LIMIT 30
  `);

  const read = id => {
    const row = get.get(validId(id));
    return row ? { ...row } : null;
  };
  const restore = rows => {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (existing.get()) throw new Error('Restore requires an empty study archive. Existing notes were not changed.');
      let count = 0;
      for (const value of rows) {
        const note = archiveNote(value);
        restoreNote.run(note.id, note.title, note.body, note.createdAt, note.updatedAt, note.revision);
        count++;
      }
      db.exec('COMMIT');
      return count;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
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
    list: () => recent.all().map(row => ({ ...row })),
    browseRecent(input, dayRange = null) {
      const cursor = parseNotePageCursor(input);
      const range = dayRange === null ? null : parseNoteDayRange(dayRange);
      if (cursor === undefined || range === undefined || (range && !cursorInNoteDay(cursor, range))) {
        throw new Error('Invalid notes page cursor or day.');
      }
      const newer = cursor?.direction === 'newer';
      const limit = NOTE_PAGE_SIZE + 1;
      let rows;
      if (range) {
        rows = cursor === null
          ? dayStart.all(range.start, range.end, limit)
          : (newer ? dayNewer : dayOlder).all(range.start, range.end, cursor.updatedAt, cursor.id, limit);
      } else {
        rows = cursor === null
          ? pageStart.all(limit)
          : (newer ? pageNewer : pageOlder).all(cursor.updatedAt, cursor.id, limit);
      }
      const extra = rows.length > NOTE_PAGE_SIZE;
      const notes = rows.slice(0, NOTE_PAGE_SIZE).map(row => ({ ...row }));
      if (newer) notes.reverse();
      const edge = (direction, row) => row ? { direction, updatedAt: row.updatedAt, id: row.id } : null;
      // Cursors are ordering boundaries, not live IDs or a database snapshot.
      return {
        notes,
        previous: (newer ? extra : cursor !== null) ? edge('newer', notes[0]) : null,
        next: (newer || extra) ? edge('older', notes.at(-1)) : null,
      };
    },
    update(id, revision, input, now = Date.now()) {
      if (!Number.isSafeInteger(revision) || revision < 1 || revision === Number.MAX_SAFE_INTEGER) throw new Error('Invalid note revision.');
      const { title, body } = noteContent(input);
      const at = timestamp(now);
      const row = revise.get(title, body, at, validId(id), revision);
      return row ? { ...row } : null;
    },
    remove(id, revision) {
      if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('Invalid note revision.');
      return remove.run(validId(id), revision).changes === 1;
    },
    search(query, dayRange = null) {
      if (typeof query !== 'string' || query.length > 160) throw new Error('Use a search of up to 160 characters.');
      const range = dayRange === null ? null : parseNoteDayRange(dayRange);
      if (dayRange !== null && !range) throw new Error('Choose a valid last-edited date.');
      const trimmed = query.trim();
      if (japaneseTerm.test(trimmed)) {
        const rows = range ? japaneseSearchEditedDay.all({ ':term': trimmed, ':start': range.start, ':end': range.end }) :
          japaneseSearch.all({ ':term': trimmed });
        return rows.map(row => ({ ...row }));
      }
      const terms = query.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [];
      if (terms.length > 12) throw new Error('Search up to 12 words at a time.');
      if (terms.length === 0) return [];
      // FTS operators are never taken from user text; each token is literal.
      const match = terms.map(term => `"${term}"`).join(' AND ');
      const rows = range ? searchEditedDay.all(match, range.start, range.end) : search.all(match);
      return rows.map(row => ({ ...row }));
    },
    exportNotes: (now = Date.now()) => exportNotes(portableRows.iterate(maxExportNotes + 1), now),
    restoreNotesIntoEmptyArchive: text => restore(readNotesExport(text)),
    restoreBackupIntoEmptyArchive(file) {
      if (existing.get()) throw new Error('Restore requires an empty study archive. Existing notes were not changed.');
      const table = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'notes' AND type = 'table'").get();
      return withBackupNotes(file, table.sql, restore);
    },
    backupToNewFolder: folder => backupStudyStore(db, folder),
    close: () => db.close(),
  };
}
