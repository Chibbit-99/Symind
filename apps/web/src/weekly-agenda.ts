import { localDay, orderedStudyBlocks, tasksForView } from './planner-store.ts';
import type { DraftTask, StudyBlock } from './planner-store.ts';

type AgendaDay = { date: string; deadlines: DraftTask[]; blocks: StudyBlock[] };

export function manualAgendaForWeek(tasks: DraftTask[], blocks: StudyBlock[], now: Date): AgendaDay[] {
  const days = Array.from({ length: 7 }, (_, offset): AgendaDay =>
    ({ date: localDay(now, offset), deadlines: [], blocks: [] }));
  const byDate = new Map(days.map(day => [day.date, day]));
  const groups = tasksForView(tasks, localDay(now));
  for (const draft of [...groups.due, ...groups.later]) {
    byDate.get(draft.dueDate)?.deadlines.push(draft);
  }
  for (const block of orderedStudyBlocks(blocks)) {
    byDate.get(block.day)?.blocks.push(block);
  }
  return days;
}

export function wireWeeklyAgenda(panel: HTMLElement) {
  const content = panel.querySelector<HTMLElement>('#weekly-agenda-days');
  if (!content) return null;
  const dateLabel = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

  return {
    clear() { content.replaceChildren(); },
    unavailable() {
      const message = document.createElement('p');
      message.textContent = 'The manual agenda is unavailable.';
      content.replaceChildren(message);
    },
    draw(days: AgendaDay[]) {
      const nodes = document.createDocumentFragment();
      for (const day of days) {
        const section = document.createElement('section');
        const heading = document.createElement('h4');
        const time = document.createElement('time');
        time.dateTime = day.date;
        time.textContent = dateLabel.format(new Date(`${day.date}T12:00:00`));
        heading.append(time);
        section.append(heading);

        if (!day.deadlines.length && !day.blocks.length) {
          const empty = document.createElement('p');
          empty.textContent = 'Nothing planned.';
          section.append(empty);
        } else {
          const items = document.createElement('ul');
          for (const draft of day.deadlines) {
            const row = document.createElement('li');
            row.textContent = `Manual deadline: ${draft.title}${draft.subject ? ` · ${draft.subject}` : ''}`;
            items.append(row);
          }
          for (const block of day.blocks) {
            const row = document.createElement('li');
            row.textContent = `Study block: ${block.start}–${block.end} · ${block.title}`;
            items.append(row);
          }
          section.append(items);
        }
        nodes.append(section);
      }
      content.replaceChildren(nodes);
    },
  };
}
