import { MAX_PILOT_CALENDAR_BYTES } from '../../../packages/shared/src/calendar.ts';
import { advanceConnectorDayBaseline } from '../../../packages/shared/src/connector-read-baseline.mts';
import { observeAllDayCalendarBytes, parseConnectorReadScope } from '../../../packages/shared/src/connector-read.ts';

type DateMove = { title: string; from: string; to: string };
type DateComparison =
  | { kind: 'range' | 'capacity' | 'incomplete' }
  | { kind: 'compared'; matched: number; moves: DateMove[] };

export async function compareCalendarDeadlineDates(older: Uint8Array, newer: Uint8Array, startDay: string,
  endDay: string): Promise<DateComparison> {
  const scope = parseConnectorReadScope({ version: 2, read: 'assignment-deadlines', sourceRevision: 1,
    sourceId: 'local-' + crypto.randomUUID(), startDay, endDay, referenceOrigin: null });
  if (!scope) return { kind: 'range' };
  if (older.byteLength > MAX_PILOT_CALENDAR_BYTES || newer.byteLength > MAX_PILOT_CALENDAR_BYTES) return { kind: 'capacity' };
  // Ordinals distinguish the selected before/after files only. Neither file's
  // timestamp asserts when it was fetched or that it came from the same feed.
  const before = await observeAllDayCalendarBytes(scope, older, 1);
  const after = await observeAllDayCalendarBytes(scope, newer, 2);
  if (before?.outcome === 'capacity' || after?.outcome === 'capacity') return { kind: 'capacity' };
  if (before?.outcome !== 'available' || after?.outcome !== 'available') return { kind: 'incomplete' };
  const baseline = advanceConnectorDayBaseline(scope, null, before);
  if (baseline.kind !== 'advanced') return { kind: 'incomplete' };
  const compared = advanceConnectorDayBaseline(scope, baseline.baseline, after);
  if (compared.kind !== 'advanced') return { kind: 'incomplete' };
  const previous = new Set(baseline.baseline.days.map(item => item.itemId));
  const moved = new Map(compared.changes.map(item => [item.source.itemId, item]));
  return {
    kind: 'compared',
    matched: after.records.filter(item => previous.has(item.source.itemId)).length,
    moves: after.records.flatMap(item => {
      const change = moved.get(item.source.itemId);
      return change ? [{ title: item.title, from: change.fromDay, to: change.toDay }] : [];
    }),
  };
}

export function wireCalendarDateComparison() {
  const form = document.querySelector<HTMLFormElement>('#calendar-date-comparison');
  const panel = form?.closest('details');
  const older = form?.querySelector<HTMLInputElement>('[name="older"]');
  const newer = form?.querySelector<HTMLInputElement>('[name="newer"]');
  const start = form?.querySelector<HTMLInputElement>('[name="from"]');
  const end = form?.querySelector<HTMLInputElement>('[name="through"]');
  const same = form?.querySelector<HTMLInputElement>('[name="same"]');
  const status = form?.querySelector<HTMLElement>('[role="status"]');
  const rows = form?.querySelector<HTMLOListElement>('ol');
  const submit = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
  const clear = form?.querySelector<HTMLButtonElement>('button[type="reset"]');
  if (!form || !panel || !older || !newer || !start || !end || !same || !status || !rows || !submit || !clear) {
    return (_visible: boolean) => {};
  }
  let available = false;
  let generation = 0;
  const ready = () => available && panel.open && !document.hidden && !form.closest('[hidden], [inert]');
  const invalidate = () => {
    generation++;
    rows.replaceChildren();
    rows.hidden = true;
    status.textContent = '';
    submit.disabled = !ready();
  };
  const reset = () => { form.reset(); invalidate(); };
  form.addEventListener('input', invalidate);
  form.addEventListener('change', invalidate);
  form.addEventListener('reset', invalidate);
  panel.addEventListener('toggle', () => {
    if (panel.open) submit.disabled = !ready();
    else reset();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!event.isTrusted || !ready() || submit.disabled) return;
    invalidate();
    const first = older.files?.[0];
    const second = newer.files?.[0];
    const from = start.value;
    const through = end.value;
    if (!first || !second || !same.checked || !from || !through ||
        Date.parse(through) - Date.parse(from) >= 31 * 86_400_000 || from > through) {
      status.textContent = 'Choose two exports from the same calendar and an inclusive date range of at most 31 days.';
      return;
    }
    const attempt = generation;
    const current = () => attempt === generation && ready() && older.files?.[0] === first &&
      newer.files?.[0] === second && start.value === from && end.value === through && same.checked;
    submit.disabled = true;
    status.textContent = 'Comparing the selected files in this browser…';
    try {
      if (first.size > MAX_PILOT_CALENDAR_BYTES || second.size > MAX_PILOT_CALENDAR_BYTES) {
        status.textContent = 'Each export must be at most 24 KiB and 48 items.';
        return;
      }
      const beforeBytes = new Uint8Array(await first.arrayBuffer());
      if (!current()) return;
      const afterBytes = new Uint8Array(await second.arrayBuffer());
      if (!current()) return;
      const result = await compareCalendarDeadlineDates(beforeBytes, afterBytes, from, through);
      if (!current()) return;
      if (result.kind !== 'compared') {
        status.textContent = result.kind === 'capacity' ? 'Each export must be at most 24 KiB and 48 items.' :
          result.kind === 'range' ? 'Choose an inclusive date range of at most 31 days.' :
          'Could not compare both exports completely. Timed or unsupported assignments may need a different workflow.';
        return;
      }
      rows.replaceChildren(...result.moves.map(move => {
        const row = document.createElement('li');
        row.textContent = `${move.title} · ${move.from} → ${move.to}`;
        return row;
      }));
      rows.hidden = result.moves.length === 0;
      status.textContent = `Matched ${result.matched} all-day deadline(s) in both files. ` +
        `${result.moves.length} had a different due date. Nothing was saved.`;
    } catch {
      if (current()) status.textContent = 'Could not read both local files. Nothing was saved.';
    } finally {
      if (current()) submit.disabled = false;
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) reset();
    else submit.disabled = !ready();
  });
  window.addEventListener('pagehide', reset);
  return (visible: boolean) => {
    available = visible;
    if (!visible) { panel.open = false; reset(); }
    else submit.disabled = !ready();
  };
}
