import { localDay, orderedStudyBlocks, tasksForView } from './planner-store.ts';
import type { DraftTask, StudyBlock } from './planner-store.ts';
import { MAX_FOCUS_MINUTES } from './focus-timer.ts';
import { studyBlockCalendarTimes } from './manual-deadline-ics.ts';

export type NextBlockTiming = 'active' | 'upcoming' | 'review-time';

type NextStudyAction =
  | { kind: 'overlap'; timeUncertain?: true }
  | { kind: 'block'; timing: NextBlockTiming; block: StudyBlock }
  | { kind: 'deadline'; timing: 'overdue' | 'today' | 'upcoming'; task: DraftTask }
  | { kind: 'empty' };

// Use a bounded exact local interval, not wall-clock subtraction across a
// missing or repeated civil hour. The prepared timer can only use whole minutes.
export function remainingBlockFocusMinutes(block: StudyBlock, now: Date): number | null {
  const times = studyBlockCalendarTimes(block);
  const at = now.getTime();
  if (!times || !Number.isFinite(at) || at < times.start || at >= times.end) return null;
  const minutes = Math.floor((times.end - at) / 60_000);
  return minutes >= 1 && minutes <= MAX_FOCUS_MINUTES ? minutes : null;
}

export function nextStudyAction(tasks: DraftTask[], blocks: StudyBlock[], now: Date): NextStudyAction {
  const today = localDay(now);
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const active = blocks.filter(block => block.day === today && block.start <= time && time < block.end);
  // A local time can repeat or be skipped on a clock-change day. Preserve
  // the saved row for manual review, but don't state an exact timing the
  // timer and calendar export cannot substantiate.
  const at = now.getTime();
  const isActive = (block: StudyBlock) => {
    const range = studyBlockCalendarTimes(block);
    return range !== null && range.start <= at && at < range.end;
  };
  if (active.length > 1) {
    return active.filter(isActive).length > 1 ? { kind: 'overlap' } : { kind: 'overlap', timeUncertain: true };
  }
  const [currentBlock] = active;
  if (currentBlock) return { kind: 'block', timing: isActive(currentBlock) ? 'active' : 'review-time', block: currentBlock };

  const groups = tasksForView(tasks, today);
  const [due] = groups.due;
  if (due) return { kind: 'deadline', timing: due.dueDate < today ? 'overdue' : 'today', task: due };

  // This is the same seven-day, inclusive local calendar window as the manual agenda.
  const horizon = localDay(now, 6);
  const [futureTask] = groups.later;
  const upcomingBlock = orderedStudyBlocks(blocks).find(block => block.day <= horizon &&
    (block.day > today || (block.day === today && block.start > time)));
  if (upcomingBlock && (!futureTask || upcomingBlock.day <= futureTask.dueDate)) {
    const range = studyBlockCalendarTimes(upcomingBlock);
    return { kind: 'block', timing: range && at < range.start ? 'upcoming' : 'review-time', block: upcomingBlock };
  }
  if (futureTask && futureTask.dueDate <= horizon) return { kind: 'deadline', timing: 'upcoming', task: futureTask };
  return { kind: 'empty' };
}
