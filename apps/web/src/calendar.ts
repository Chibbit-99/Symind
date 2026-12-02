import type { CalendarTime } from '../../../packages/shared/src/calendar.ts';
import { MAX_CALENDAR_BYTES, previewCalendar } from '../../../packages/shared/src/calendar.ts';

function label(time: CalendarTime): string {
  switch (time.kind) {
    case 'date': return `${time.value} (all day)`;
    case 'floating': return `${time.value.replace('T', ' ')} (local time, no zone specified)`;
    case 'instant':
      return `${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short',
        timeZone: time.timeZone }).format(new Date(time.value))} (${time.timeZone})`;
  }
}

export function wireCalendarPreview() {
  const section = document.getElementById('calendar-preview');
  const input = document.querySelector<HTMLInputElement>('#calendar-file');
  const status = document.getElementById('calendar-status');
  const list = document.getElementById('calendar-items');
  if (!section || !input || !status || !list) return (_visible: boolean) => {};

  let change = 0;
  input.addEventListener('change', async () => {
    const attempt = ++change;
    const file = input.files?.[0];
    list.replaceChildren();
    status.textContent = '';
    if (section.hidden || !file) return;
    if (file.size > MAX_CALENDAR_BYTES) {
      status.textContent = 'Choose a calendar file of 256 KiB or less.';
      return;
    }
    status.textContent = 'Reading the file on this device…';
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (attempt !== change) return;
      const result = previewCalendar(bytes);
      const rows = document.createDocumentFragment();
      for (const item of result.items) {
        const li = document.createElement('li');
        li.textContent = `${item.title} · ${item.kind === 'deadline' ? 'Due ' : ''}${label(item.when)}`;
        if (item.sourceUrl) {
          const link = document.createElement('a');
          link.href = item.sourceUrl;
          link.rel = 'noopener noreferrer';
          link.target = '_blank';
          link.textContent = 'Open calendar item source';
          li.append(' · ', link);
        }
        rows.append(li);
      }
      list.replaceChildren(rows);
      status.textContent = `${result.items.length} item(s) · ${result.skipped} skipped (unsupported, inactive, or incomplete)`;
    } catch (error) {
      if (attempt === change) status.textContent = error instanceof Error ? error.message : 'Unable to read this file.';
    }
  });

  return (visible: boolean) => {
    section.hidden = !visible;
    if (visible) return;
    change++;
    input.value = '';
    status.textContent = '';
    list.replaceChildren();
  };
}
