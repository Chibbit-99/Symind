import type { CalendarItem, CalendarPreview } from '../../../packages/shared/src/calendar.ts';

export type ImportedItem = Pick<CalendarItem, 'kind' | 'title' | 'when' | 'sourceUrl'>;
export type SavedCalendar = { importedAt: number; items: ImportedItem[]; skipped: number };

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
  const access = (change?: SavedCalendar | null): Promise<SavedCalendar | null> => new Promise((resolve, reject) => {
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
        const tx = db.transaction('imports', change === undefined ? 'readonly' : 'readwrite');
        const table = tx.objectStore('imports');
        const request = change === undefined ? table.get('snapshot') :
          change === null ? table.delete('snapshot') : table.put(change, 'snapshot');
        tx.oncomplete = () => {
          db.close();
          resolve(change === undefined ? request.result ?? null : change);
        };
        tx.onabort = () => { db.close(); fail(); };
      } catch { db.close(); fail(); }
    };
  });
  return {
    read: () => access(),
    save: (preview: CalendarPreview, now = Date.now()) => {
      if (preview.items.length === 0) return Promise.reject(new Error('No supported calendar items to save.'));
      return access(snapshot(preview, now));
    },
    remove: () => access(null),
  };
}
