import { localDay, orderedStudyBlocks, tasksForView } from './planner-store.ts';
import type { DraftTask, StudyBlock } from './planner-store.ts';

type NextStudyAction =
  | { kind: 'overlap' }
  | { kind: 'block'; timing: 'active' | 'upcoming'; block: StudyBlock }
  | { kind: 'deadline'; timing: 'overdue' | 'today' | 'upcoming'; task: DraftTask }
  | { kind: 'empty' };

export function nextStudyAction(tasks: DraftTask[], blocks: StudyBlock[], now: Date): NextStudyAction {
  const today = localDay(now);
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const active = blocks.filter(block => block.day === today && block.start <= time && time < block.end);
  if (active.length > 1) return { kind: 'overlap' };
  const [currentBlock] = active;
  if (currentBlock) return { kind: 'block', timing: 'active', block: currentBlock };

  const groups = tasksForView(tasks, today);
  const [due] = groups.due;
  if (due) return { kind: 'deadline', timing: due.dueDate < today ? 'overdue' : 'today', task: due };

  // This is the same seven-day, inclusive local calendar window as the manual agenda.
  const horizon = localDay(now, 6);
  const [futureTask] = groups.later;
  const upcomingBlock = orderedStudyBlocks(blocks).find(block => block.day <= horizon &&
    (block.day > today || (block.day === today && block.start > time)));
  if (upcomingBlock && (!futureTask || upcomingBlock.day <= futureTask.dueDate)) {
    return { kind: 'block', timing: 'upcoming', block: upcomingBlock };
  }
  if (futureTask && futureTask.dueDate <= horizon) return { kind: 'deadline', timing: 'upcoming', task: futureTask };
  return { kind: 'empty' };
}
