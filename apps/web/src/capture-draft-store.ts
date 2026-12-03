// This database is separate from the browser planner and desktop archive.
// Workspace IDs are opaque local keys, not authentication or authorization.
const databaseName = 'symind-local-capture-drafts';
const workspaceStore = 'workspaces';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const MAX_CAPTURE_DRAFTS = 32;
export const MAX_CAPTURE_TEXT = 4096;

export type CaptureDraft = { id: string; text: string };
type CaptureDraftStore = {
  list: () => Promise<CaptureDraft[]>;
  save: (input: CaptureDraft) => Promise<'saved' | 'unchanged'>;
  remove: (id: string) => Promise<boolean>;
  close: () => void;
};
type Operation<T> = { value: T; next?: CaptureDraft[] };

function canonicalID(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value);
}

function checkedDraft(value: unknown): CaptureDraft {
  if (!value || typeof value !== 'object' || !('id' in value) || !('text' in value) ||
    !Object.hasOwn(value, 'id') || !Object.hasOwn(value, 'text') || Reflect.ownKeys(value).length !== 2 ||
    !canonicalID(value.id) || typeof value.text !== 'string' ||
    value.text.length > MAX_CAPTURE_TEXT || !value.text.trim() || value.text.includes('\0')) {
    throw new Error('Expected a stable draft ID and bounded, nonempty plain text.');
  }
  return { id: value.id, text: value.text };
}

function readStoredDrafts(value: unknown): CaptureDraft[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_CAPTURE_DRAFTS) {
    throw new Error('Local capture drafts could not be read.');
  }
  try {
    const drafts = Array.from(value, checkedDraft);
    if (new Set(drafts.map(draft => draft.id)).size === drafts.length) return drafts;
  } catch {
    // Do not surface stored content in validation errors.
  }
  throw new Error('Local capture drafts could not be read.');
}

export async function openCaptureDraftStore(factory: IDBFactory, workspaceId: string): Promise<CaptureDraftStore> {
  if (!canonicalID(workspaceId)) throw new Error('Choose an explicit local workspace ID.');

  return new Promise((resolve, reject) => {
    const open = factory.open(databaseName, 1);
    let blocked = false;
    open.onblocked = () => {
      blocked = true;
      reject(new Error('Close other Symind tabs and try opening local drafts again.'));
    };
    open.onerror = () => reject(new Error('Local capture storage is unavailable.'));
    open.onupgradeneeded = () => { open.result.createObjectStore(workspaceStore); };
    open.onsuccess = () => {
      const db = open.result;
      const close = () => db.close();
      if (blocked) { close(); return; }
      db.onversionchange = close;

      function access<T>(mode: 'readonly' | 'readwrite', operation: (drafts: CaptureDraft[]) => Operation<T>): Promise<T> {
        return new Promise((finish, fail) => {
          const failure = () => fail(new Error('Could not finish using local capture drafts.'));
          let tx: IDBTransaction;
          try { tx = db.transaction(workspaceStore, mode); }
          catch { failure(); return; }
          const store = tx.objectStore(workspaceStore);
          const request = store.get(workspaceId);
          let outcome: Operation<T> | undefined;
          tx.onabort = failure;
          tx.oncomplete = () => { if (outcome) finish(outcome.value); else failure(); };
          request.onsuccess = () => {
            try {
              outcome = operation(readStoredDrafts(request.result));
              if (outcome.next) {
                if (outcome.next.length) store.put(outcome.next, workspaceId);
                else store.delete(workspaceId);
              }
            } catch (error) {
              fail(error);
              tx.abort();
            }
          };
        });
      }

      resolve({
        list: () => access('readonly', drafts => ({ value: drafts })),
        // The caller must make this an explicit local save. There is no upload
        // or transfer stage, and no persistent receipt after removal.
        async save(input) {
          const draft = checkedDraft(input);
          return access<'saved' | 'unchanged'>('readwrite', drafts => {
            const existing = drafts.find(item => item.id === draft.id);
            if (existing?.text === draft.text) return { value: 'unchanged' };
            if (existing) throw new Error('That local draft ID already has different text.');
            if (drafts.length >= MAX_CAPTURE_DRAFTS) {
              throw new Error('This workspace is full. Remove a local capture draft first.');
            }
            return { value: 'saved', next: [...drafts, draft] };
          });
        },
        async remove(id) {
          if (!canonicalID(id)) throw new Error('Choose a stable local draft ID.');
          return access('readwrite', drafts => {
            const next = drafts.filter(draft => draft.id !== id);
            if (next.length === drafts.length) return { value: false };
            return { value: true, next };
          });
        },
        close,
      });
    };
  });
}
