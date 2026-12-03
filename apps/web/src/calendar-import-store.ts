import type { CalendarItem, CalendarPreview } from '../../../packages/shared/src/calendar.ts';
import { MAX_CALENDAR_ITEMS } from '../../../packages/shared/src/calendar.ts';

export type ImportedItem = Pick<CalendarItem, 'kind' | 'title' | 'when' | 'sourceUrl'>;
export type SavedCalendar = { importedAt: number; items: ImportedItem[]; skipped: number };
type Removal = { kind: 'removed' } | { kind: 'changed'; current: SavedCalendar | null };

function sameSnapshot(expected: SavedCalendar, current: SavedCalendar): boolean {
  if (expected.importedAt !== current.importedAt || expected.skipped !== current.skipped ||
    expected.items.length > MAX_CALENDAR_ITEMS || expected.items.length !== current.items.length) return false;
  for (let index = 0; index < expected.items.length; index++) {
    const item = expected.items[index];
    const other = current.items[index];
    if (!item || !other || item.kind !== other.kind || item.title !== other.title || item.sourceUrl !== other.sourceUrl ||
      item.when.kind !== other.when.kind || item.when.value !== other.when.value) return false;
    if (item.when.kind === 'instant' &&
      (other.when.kind !== 'instant' || item.when.timeZone !== other.when.timeZone)) return false;
  }
  return true;
}

export function snapshot(preview: CalendarPreview, importedAt: number): SavedCalendar {
  return {
    importedAt,
    skipped: preview.skipped,
    items: preview.items.map(({ kind, title, when, sourceUrl }) => ({ kind, title, when, sourceUrl })),
  };
}

// Persist one normalized export per browser profile, never the source file.
// A failed write leaves the existing snapshot intact.
export function calendarStorage(factory: IDBFactory) {
  const transact = <T>(mode: IDBTransactionMode, run: (table: IDBObjectStore, tx: IDBTransaction) => () => T):
    Promise<T> => new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Calendar storage is unavailable in this browser.'));
    const open = factory.open('symind-calendar-import', 1);
    let blocked = false;
    open.onupgradeneeded = () => { open.result.createObjectStore('imports'); };
    open.onblocked = () => { blocked = true; fail(); };
    open.onerror = fail;
    open.onsuccess = () => {
      const db = open.result;
      if (blocked) { db.close(); return; }
      db.onversionchange = () => db.close();
      try {
        const tx = db.transaction('imports', mode);
        const result = run(tx.objectStore('imports'), tx);
        tx.oncomplete = () => {
          db.close();
          resolve(result());
        };
        tx.onabort = () => { db.close(); fail(); };
      } catch { db.close(); fail(); }
    };
  });
  return {
    read: () => transact<SavedCalendar | null>('readonly', table => {
      const request = table.get('snapshot');
      return () => request.result ?? null;
    }),
    save: (preview: CalendarPreview, now = Date.now()) => {
      if (preview.items.length === 0) return Promise.reject(new Error('No supported calendar items to save.'));
      const next = snapshot(preview, now);
      return transact('readwrite', table => {
        table.put(next, 'snapshot');
        return () => next;
      });
    },
    remove: (expected: SavedCalendar) => transact<Removal>('readwrite', (table, tx) => {
      // Compare and delete under the same transaction. Timestamps alone can
      // collide, and another tab may have replaced the reviewed snapshot.
      let result: Removal = { kind: 'changed', current: null };
      const request = table.get('snapshot');
      request.onsuccess = () => {
        try {
          const current: SavedCalendar | null = request.result ?? null;
          if (current && sameSnapshot(expected, current)) {
            table.delete('snapshot');
            result = { kind: 'removed' };
          } else {
            result = { kind: 'changed', current };
          }
        } catch { tx.abort(); }
      };
      return () => result;
    }),
  };
}
