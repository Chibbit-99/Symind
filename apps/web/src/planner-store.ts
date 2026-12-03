export type DraftTask = {
  id: string;
  title: string;
  subject: string;
  dueDate: string;
  completed: boolean;
  snoozedUntil: string | null;
};
export type DraftInput = Pick<DraftTask, 'id' | 'title' | 'subject' | 'dueDate'>;
export type DraftChange =
  | { kind: 'add'; input: DraftInput }
  | { kind: 'complete' | 'reopen' | 'remove' | 'unsnooze'; id: string }
  | { kind: 'snooze'; id: string; until: string; today: string };
export const MAX_DRAFTS = 200;
export type StudyHours = { start: string; end: string };
const studyHoursKey = 'study-hours';
const wallTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export function validateStudyHours({ start, end }: StudyHours): StudyHours {
  if (!wallTime.test(start) || !wallTime.test(end) || start >= end) {
    throw new Error('Choose a start time before the end time on the same day.');
  }
  return { start, end };
}

function storedStudyHours(value: unknown): StudyHours | null {
  if (!value || typeof value !== 'object' || !('start' in value) || !('end' in value) ||
    typeof value.start !== 'string' || typeof value.end !== 'string') return null;
  try { return validateStudyHours({ start: value.start, end: value.end }); }
  catch { return null; }
}

export function isLocalDay(value: string): boolean {
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function localDay(date: Date, daysFromNow = 0): string {
  // Noon avoids moving a floating date by converting through UTC or a DST midnight.
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate() + daysFromNow, 12);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(v => String(v).padStart(2, '0')).join('-');
}

export function tasksForView(tasks: DraftTask[], today: string, subject = '') {
  const groups = { due: [] as DraftTask[], later: [] as DraftTask[],
    snoozed: [] as DraftTask[], completed: [] as DraftTask[] };
  for (const task of [...tasks].sort((a, b) => a.dueDate.localeCompare(b.dueDate) ||
    a.title.localeCompare(b.title) || a.id.localeCompare(b.id))) {
    if (subject && task.subject !== subject) continue;
    if (task.completed) groups.completed.push(task);
    else if (task.snoozedUntil && task.snoozedUntil > today) groups.snoozed.push(task);
    else if (task.dueDate <= today) groups.due.push(task);
    else groups.later.push(task);
  }
  return groups;
}

function apply(drafts: DraftTask[], change: DraftChange): DraftTask[] {
  if (change.kind === 'add') {
    const { id, dueDate } = change.input;
    const title = change.input.title.trim();
    const subject = change.input.subject.trim();
    if (!/^[a-zA-Z0-9-]{1,64}$/.test(id) || !title || title.length > 160 ||
      subject.length > 60 || !isLocalDay(dueDate)) {
      throw new Error('Enter a title, a valid due date, and an optional subject.');
    }
    if (drafts.some(task => task.id === id)) return drafts;
    if (drafts.length >= MAX_DRAFTS) throw new Error('The browser draft list is full. Remove a draft first.');
    return [...drafts, { id, title, subject, dueDate, completed: false, snoozedUntil: null }];
  }
  const task = drafts.find(draft => draft.id === change.id);
  if (!task) throw new Error('That draft is no longer available. Refresh the list.');
  if (change.kind === 'remove') return drafts.filter(draft => draft.id !== task.id);
  let next: DraftTask;
  if (change.kind === 'snooze') {
    if (task.completed || !isLocalDay(change.today) || !isLocalDay(change.until) || change.until <= change.today) {
      throw new Error('Choose a future day for a draft that is not completed.');
    }
    next = { ...task, snoozedUntil: change.until };
  } else {
    next = { ...task, snoozedUntil: null,
      completed: change.kind === 'complete' || (change.kind === 'unsnooze' && task.completed) };
  }
  return drafts.map(draft => draft.id === task.id ? next : draft);
}

export function openDraftStore(factory: IDBFactory): Promise<{
  read: () => Promise<DraftTask[]>;
  readStudyHours: () => Promise<StudyHours | null>;
  writeStudyHours: (value: StudyHours | null) => Promise<void>;
  update: (change: DraftChange) => Promise<DraftTask[]>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const open = factory.open('symind-browser-drafts', 1);
    let blocked = false;
    open.onupgradeneeded = () => { open.result.createObjectStore('planner'); };
    open.onblocked = () => { blocked = true; reject(new Error('Close other Symind tabs and try again.')); };
    open.onerror = () => reject(new Error('Browser storage is unavailable.'));
    open.onsuccess = () => {
      const db = open.result;
      if (blocked) { db.close(); return; }
      db.onversionchange = () => db.close();
      function access(change?: DraftChange): Promise<DraftTask[]> {
        return new Promise((finish, fail) => {
          const tx = db.transaction('planner', change ? 'readwrite' : 'readonly');
          const table = tx.objectStore('planner');
          const request = table.get('drafts');
          let output: DraftTask[] = [];
          tx.oncomplete = () => finish(output);
          tx.onabort = () => fail(new Error('Could not finish using browser storage. Try refreshing.'));
          request.onsuccess = () => {
            const current: DraftTask[] = request.result ?? [];
            try {
              output = change ? apply(current, change) : current;
              if (change && output !== current) table.put(output, 'drafts');
            } catch (error) {
              fail(error);
              tx.abort();
            }
          };
        });
      }
      function readStudyHours(): Promise<StudyHours | null> {
        return new Promise((finish, fail) => {
          const tx = db.transaction('planner', 'readonly');
          const request = tx.objectStore('planner').get(studyHoursKey);
          tx.oncomplete = () => finish(storedStudyHours(request.result));
          tx.onabort = () => fail(new Error('Could not read preferred study hours from this browser.'));
        });
      }
      async function writeStudyHours(value: StudyHours | null): Promise<void> {
        const hours = value === null ? null : validateStudyHours(value);
        await new Promise<void>((finish, fail) => {
          const tx = db.transaction('planner', 'readwrite');
          const table = tx.objectStore('planner');
          tx.oncomplete = () => finish();
          tx.onabort = () => fail(new Error('Could not save preferred study hours in this browser.'));
          if (hours === null) table.delete(studyHoursKey);
          else table.put(hours, studyHoursKey);
        });
      }
      resolve({
        read: () => access(), update: change => access(change), readStudyHours, writeStudyHours, close: () => db.close(),
      });
    };
  });
}
