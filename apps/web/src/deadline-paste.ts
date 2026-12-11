import { isLocalDay, MAX_DEADLINES_FROM_COPY } from './planner-store.ts';
import type { DraftDetails } from './planner-store.ts';

const maxPaste = 1_500;
type Parsed = { ok: true; rows: DraftDetails[] } | { ok: false; message: string };
type AddRows = (rows: readonly DraftDetails[], mayWrite: () => boolean) => Promise<{ added: boolean; message: string }>;

export function parseManualDeadlinePaste(raw: string): Parsed {
  if (raw.length > maxPaste) return { ok: false, message: 'Use up to 1,500 characters. Nothing was added.' };
  const lines = raw.replace(/^\ufeff/u, '').split(/\r?\n/u);
  if (lines.at(-1) === '') lines.pop();
  const header = lines.shift();
  const columns = header === 'title\tdue_date\tsubject' ? 3 : header === 'title\tdue_date' ? 2 : 0;
  if (!columns || lines.length < 1 || lines.length > MAX_DEADLINES_FROM_COPY) {
    return { ok: false, message: 'Include the tab-separated header and one to five deadline rows. Nothing was added.' };
  }
  const rows: DraftDetails[] = [];
  const unique = new Set<string>();
  for (const [index, line] of lines.entries()) {
    const fields = line.split('\t');
    const [rawTitle, dueDate, rawSubject = ''] = fields;
    const title = rawTitle?.trim();
    const subject = rawSubject.trim();
    if (fields.length !== columns || !title || title.length > 160 || subject.length > 60 ||
        !dueDate || !isLocalDay(dueDate) || /[\p{Cc}\p{Cs}]/u.test(rawTitle + rawSubject)) {
      return { ok: false, message: `Check line ${index + 2} for a title, a YYYY-MM-DD date and the expected columns. Nothing was added.` };
    }
    const row = { title, dueDate, subject };
    const key = JSON.stringify(row);
    if (unique.has(key)) return { ok: false, message: 'The pasted list contains a duplicate. Nothing was added.' };
    unique.add(key);
    rows.push(row);
  }
  return { ok: true, rows };
}

export function wireDeadlinePaste(panel: HTMLElement, add: AddRows) {
  const section = panel.querySelector<HTMLDetailsElement>('#deadline-paste');
  const input = section?.querySelector<HTMLTextAreaElement>('#deadline-paste-input');
  const preview = section?.querySelector<HTMLButtonElement>('#deadline-paste-preview');
  const status = section?.querySelector<HTMLElement>('#deadline-paste-status');
  const review = section?.querySelector<HTMLElement>('#deadline-paste-review');
  const list = review?.querySelector<HTMLElement>('#deadline-paste-rows');
  const cancel = review?.querySelector<HTMLButtonElement>('#deadline-paste-cancel');
  const confirm = review?.querySelector<HTMLButtonElement>('#deadline-paste-confirm');
  if (!section || !input || !preview || !status || !review || !list || !cancel || !confirm) return () => {};

  let current: { raw: string; rows: DraftDetails[] } | null = null;
  let pending: object | null = null;
  const visible = () => !panel.hidden && section.open && document.visibilityState === 'visible';
  const controls = () => {
    input.disabled = preview.disabled = pending !== null;
    cancel.disabled = confirm.disabled = pending !== null || current === null;
  };
  const clearReview = (message = '') => {
    current = null;
    pending = null;
    list.replaceChildren();
    review.hidden = true;
    status.textContent = message;
    controls();
  };
  input.addEventListener('input', () => {
    if (visible() && !pending) clearReview();
  });
  preview.addEventListener('click', event => {
    if (!event.isTrusted || !visible() || pending || preview.disabled) return;
    clearReview();
    const raw = input.value;
    const parsed = parseManualDeadlinePaste(raw);
    if (!parsed.ok) { status.textContent = parsed.message; input.focus(); return; }
    current = { raw, rows: parsed.rows };
    list.replaceChildren(...parsed.rows.map(({ title, dueDate, subject }) => {
      const row = document.createElement('li');
      row.textContent = `${title} · Due ${dueDate} · ${subject || 'No subject'}`;
      return row;
    }));
    review.hidden = false;
    controls();
    cancel.focus();
  });
  cancel.addEventListener('click', event => {
    if (!event.isTrusted || !visible() || pending || review.hidden) return;
    clearReview('Review canceled. Nothing was added.');
    preview.focus();
  });
  confirm.addEventListener('click', async event => {
    const selected = current;
    if (!event.isTrusted || !selected || !visible() || pending || confirm.disabled || review.hidden) return;
    if (input.value !== selected.raw) {
      clearReview('The pasted text changed. Review it again. Nothing was added.');
      input.focus();
      return;
    }
    const token = {};
    pending = token;
    controls();
    const stillReviewed = () => pending === token && current === selected && input.value === selected.raw &&
      visible() && !review.hidden;
    try {
      const result = await add(selected.rows, stillReviewed);
      if (!stillReviewed()) return;
      if (result.added) input.value = '';
      clearReview(result.message);
      input.focus();
    } catch {
      if (!stillReviewed()) return;
      clearReview('Could not confirm the add. Check your saved deadlines before trying again.');
      input.focus();
    } finally {
      if (pending === token) clearReview();
    }
  });
  section.addEventListener('toggle', () => { if (!section.open) clearReview(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) clearReview(); });
  const reset = () => {
    input.value = '';
    section.open = false;
    clearReview();
  };
  window.addEventListener('pagehide', reset);
  return reset;
}
