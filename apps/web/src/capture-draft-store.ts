// This database is separate from the browser planner and desktop archive.
// Workspace IDs are opaque local keys, not authentication or authorization.
const databaseName = 'symind-local-capture-drafts';
const workspaceStore = 'workspaces';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const MAX_CAPTURE_DRAFTS = 32;
export const MAX_CAPTURE_TEXT = 4096;

export type CaptureDraft = { id: string; text: string };
type PreparedCapture<T> = Readonly<{ draft: Readonly<CaptureDraft>; commit: () => Promise<T> }>;
type CaptureDraftStore = {
  list: () => Promise<CaptureDraft[]>;
  prepareSave: (input: CaptureDraft) => Promise<PreparedCapture<'saved' | 'unchanged' | 'stale'>>;
  prepareRemoval: (id: string) => Promise<PreparedCapture<'removed' | 'missing' | 'stale'> | null>;
  close: () => void;
};
type Workspace = { revision: string | null; drafts: CaptureDraft[] };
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

function readWorkspace(value: unknown): Workspace {
  if (value === undefined) return { revision: null, drafts: [] };
  // Preserve the dormant adapter’s original storage without a write on review.
  if (Array.isArray(value)) return { revision: null, drafts: readStoredDrafts(value) };
  if (!value || typeof value !== 'object' || !('revision' in value) || !('drafts' in value) ||
    !Object.hasOwn(value, 'revision') || !Object.hasOwn(value, 'drafts') || Reflect.ownKeys(value).length !== 2 ||
    !canonicalID(value.revision)) throw new Error('Local capture drafts could not be read.');
  return { revision: value.revision, drafts: readStoredDrafts(value.drafts) };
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

      function access<T>(mode: 'readonly' | 'readwrite', operation: (workspace: Workspace) => Operation<T>): Promise<T> {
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
              outcome = operation(readWorkspace(request.result));
              if (outcome.next) {
                // Retain a single opaque marker even when the list is empty.
                // No deleted ID, text, hash or per-draft tombstone survives.
                store.put({ revision: crypto.randomUUID(), drafts: outcome.next }, workspaceId);
              }
            } catch (error) {
              fail(error);
              tx.abort();
            }
          };
        });
      }

      resolve({
        list: () => access('readonly', ({ drafts }) => ({ value: drafts })),
        // A prepared action belongs to this open handle and its reviewed
        // revision, not to a queue. Never prepare a new action as a retry.
        async prepareSave(input) {
          const draft = Object.freeze(checkedDraft(input));
          const expected = await access('readonly', ({ revision }) => ({ value: revision }));
          const commit = () => access<'saved' | 'unchanged' | 'stale'>('readwrite', ({ revision, drafts }) => {
            const existing = drafts.find(item => item.id === draft.id);
            // A matching live record is an idempotent no-op, even if another
            // transaction just saved it. It never authorizes recreating it.
            if (existing?.text === draft.text) return { value: 'unchanged' };
            if (revision !== expected) return { value: 'stale' };
            if (existing) throw new Error('That local draft ID already has different text.');
            if (drafts.length >= MAX_CAPTURE_DRAFTS) {
              throw new Error('This workspace is full. Remove a local capture draft first.');
            }
            return { value: 'saved', next: [...drafts, draft] };
          });
          return Object.freeze({ draft, commit });
        },
        async prepareRemoval(id) {
          if (!canonicalID(id)) throw new Error('Choose a stable local draft ID.');
          const reviewed = await access('readonly', ({ revision, drafts }) => ({
            value: { revision, draft: drafts.find(draft => draft.id === id) },
          }));
          if (!reviewed.draft) return null;
          const draft = Object.freeze(reviewed.draft);
          const commit = () => access<'removed' | 'missing' | 'stale'>('readwrite', ({ revision, drafts }) => {
            if (!drafts.some(item => item.id === id)) return { value: 'missing' };
            if (revision !== reviewed.revision) return { value: 'stale' };
            return { value: 'removed', next: drafts.filter(item => item.id !== id) };
          });
          return Object.freeze({ draft, commit });
        },
        close,
      });
    };
  });
}
