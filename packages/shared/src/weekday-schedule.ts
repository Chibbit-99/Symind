export type WeekdaySchedule = { localTime: string; timeZone: string };
const dayMs = 86_400_000;

function formatter(timeZone: string) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone, calendar: 'gregory', numberingSystem: 'latn', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

export function weekdaySchedule(localTime: unknown, timeZone: unknown): WeekdaySchedule | null {
  if (typeof localTime !== 'string' || localTime.length !== 5 ||
      !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(localTime) ||
      typeof timeZone !== 'string' || !/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(timeZone) ||
      /\s/.test(timeZone)) return null;
  try { return { localTime, timeZone: formatter(timeZone).resolvedOptions().timeZone }; }
  catch { return null; }
}

export function nextWeekdayOccurrence(after: number, schedule: WeekdaySchedule): number | null {
  if (!Number.isSafeInteger(after) || after <= 0 || after > 253_398_000_000_000) return null;
  const valid = weekdaySchedule(schedule.localTime, schedule.timeZone);
  if (!valid) return null;
  const fmt = formatter(valid.timeZone);
  const numbers = (ms: number) => {
    const fields = new Map(fmt.formatToParts(ms).map(p => [p.type, Number(p.value)]));
    return Date.UTC(fields.get('year') ?? 0, (fields.get('month') ?? 1) - 1, fields.get('day') ?? 1,
      fields.get('hour') ?? 0, fields.get('minute') ?? 0, fields.get('second') ?? 0);
  };
  const startDay = Math.floor(numbers(after) / dayMs) * dayMs;
  const offset = (Number(valid.localTime.slice(0, 2)) * 60 + Number(valid.localTime.slice(3))) * 60_000;
  for (let i = 0; i < 9; i++) {
    const date = startDay + i * dayMs;
    const weekday = new Date(date).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const wall = date + offset;
    const values: number[] = [];
    for (const probe of [wall - dayMs, wall, wall + dayMs]) {
      const instant = wall - (numbers(probe) - probe);
      if (numbers(instant) === wall) values.push(instant);
    }
    // Skip nonexistent local times. Repeated wall time selects the earlier side once only.
    const first = Math.min(...values);
    if (Number.isFinite(first) && first > after) return first;
  }
  return null;
}
