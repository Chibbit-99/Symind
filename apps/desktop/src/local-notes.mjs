import { cursorInNoteDay, NOTE_PAGE_SIZE, openStudyStore, parseNoteDayRange, parseNotePageCursor } from './study-store.mjs';

const maxBytes = 64 * 1024;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const NOTE_RESULT_LIMIT = NOTE_PAGE_SIZE;

const keysAre = (input, ...keys) => input !== null && typeof input === 'object' &&
  Object.getPrototypeOf(input) === Object.prototype &&
  Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key));
const textOf = (value, limit) => typeof value === 'string' && value.length <= limit;

export function parseNotesRequest(input) {
  switch (input?.operation) {
    case 'list':
      return keysAre(input, 'operation') ? { operation: 'list' } : null;
    case 'browse': {
      const hasRange = keysAre(input, 'operation', 'cursor', 'range');
      if (!hasRange && !keysAre(input, 'operation', 'cursor')) return null;
      const cursor = parseNotePageCursor(input.cursor);
      if (cursor === undefined) return null;
      if (!hasRange) return { operation: 'browse', cursor };
      const range = parseNoteDayRange(input.range);
      return range && cursorInNoteDay(cursor, range) ? { operation: 'browse', cursor, range } : null;
    }
    case 'search': {
      const hasRange = keysAre(input, 'operation', 'query', 'range');
      if ((!hasRange && !keysAre(input, 'operation', 'query')) || !textOf(input.query, 160) ||
          /\p{Cc}/u.test(input.query) ||
          (input.query.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu)?.length ?? 0) > 12 ||
          !input.query.trim()) return null;
      const query = input.query.trim();
      if (!hasRange) return { operation: 'search', query };
      const range = parseNoteDayRange(input.range);
      return range ? { operation: 'search', query, range } : null;
    }
    case 'read':
      return keysAre(input, 'operation', 'id') && textOf(input.id, 36) && idPattern.test(input.id)
        ? { operation: 'read', id: input.id } : null;
    case 'remove':
      return keysAre(input, 'operation', 'id', 'revision') && textOf(input.id, 36) && idPattern.test(input.id) &&
        Number.isSafeInteger(input.revision) && input.revision >= 1
        ? { operation: 'remove', id: input.id, revision: input.revision } : null;
    case 'create':
    case 'update': {
      const update = input.operation === 'update';
      if (!keysAre(input, 'operation', 'title', 'body', ...(update ? ['id', 'revision'] : [])) ||
          !textOf(input.title, 160) || /\p{Cc}/u.test(input.title) || !input.title.trim() ||
          !textOf(input.body, maxBytes) || input.body.includes('\0') ||
          Buffer.byteLength(input.body, 'utf8') > maxBytes) return null;
      const content = { title: input.title.trim(), body: input.body };
      if (!update) return { operation: 'create', ...content };
      if (!textOf(input.id, 36) || !idPattern.test(input.id) || !Number.isSafeInteger(input.revision) ||
          input.revision < 1 || input.revision >= Number.MAX_SAFE_INTEGER) return null;
      return { operation: 'update', id: input.id, revision: input.revision, ...content };
    }
    default: return null;
  }
}

const summary = row => ({ id: row.id, title: row.title, updatedAt: row.updatedAt });
const selectNote = row => ({ ...summary(row), body: row.body, revision: row.revision });

export function runLocalNotes(archivePath, request) {
  const input = parseNotesRequest(request);
  if (!input) return { status: 'invalid' };
  let store;
  try {
    const writes = input.operation === 'create' || input.operation === 'update' || input.operation === 'remove';
    store = openStudyStore(archivePath, { readOnly: !writes });
    switch (input.operation) {
      case 'list':
        return { status: 'complete', notes: store.list().slice(0, NOTE_RESULT_LIMIT).map(summary) };
      case 'browse': {
        const page = store.browseRecent(input.cursor, input.range ?? null);
        return { status: 'complete', notes: page.notes.map(summary), previous: page.previous, next: page.next };
      }
      case 'search':
        return { status: 'complete', notes: store.search(input.query, input.range ?? null).slice(0, NOTE_RESULT_LIMIT).map(summary) };
      case 'read': {
        const row = store.read(input.id);
        return row ? { status: 'complete', note: selectNote(row) } : { status: 'not_found' };
      }
      case 'create':
        return { status: 'complete', note: selectNote(store.create(input)) };
      case 'update': {
        const row = store.update(input.id, input.revision, input);
        if (row) return { status: 'complete', note: selectNote(row) };
        return { status: 'conflict' };
      }
      case 'remove':
        return { status: store.remove(input.id, input.revision) ? 'complete' : 'conflict' };
      default:
        return { status: 'invalid' };
    }
  } catch {
    return { status: 'failed' };
  } finally {
    store?.close();
  }
}
