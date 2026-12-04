// Projection for already-held local candidates, not an archive query or a
// scheduling policy. The caller supplies the local calendar date explicitly.
const MAX_CANDIDATES = 250;
const MAX_DUE_CARDS = 10; // The existing Quick Review session limit.
const monthDays = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

type DueSelection = { kind: 'ready'; keys: readonly string[]; additionalDueInCandidates: number } |
  { kind: 'invalid' };

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 10 || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8));
  if (year === 0 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= (month === 2 && leap ? 29 : monthDays[month - 1] ?? 0);
}

function ownData(object: object, field: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, field);
  return descriptor?.enumerable && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Oldest visible due date first, then opaque ASCII key. Unscheduled and future
 * cards are not selected. The additional count is only for the supplied
 * candidates; this does not imply a total for an archive.
 */
export function selectDuePractice(candidates: unknown, today: unknown): DueSelection {
  const invalid = { kind: 'invalid' } as const;
  if (!isCalendarDate(today)) return invalid;
  try {
    if (!Array.isArray(candidates) || Object.getPrototypeOf(candidates) !== Array.prototype) return invalid;
    const length: unknown = Object.getOwnPropertyDescriptor(candidates, 'length')?.value;
    if (typeof length !== 'number' || !Number.isInteger(length) || length < 0 || length > MAX_CANDIDATES ||
        Reflect.ownKeys(candidates).length !== length + 1) return invalid;

    const due: { key: string; dueOn: string }[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < length; index++) {
      const row = ownData(candidates, String(index));
      if (row === null || typeof row !== 'object') return invalid;
      const prototype: unknown = Object.getPrototypeOf(row);
      if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(row).length !== 2) return invalid;
      const key = ownData(row, 'key');
      const dueOn = ownData(row, 'dueOn');
      if (typeof key !== 'string' || key.length < 1 || key.length > 64 ||
          /[^A-Za-z0-9_-]/.test(key) || seen.has(key) ||
          (dueOn !== null && !isCalendarDate(dueOn))) return invalid;
      seen.add(key);
      if (dueOn !== null && dueOn <= today) due.push({ key, dueOn });
    }
    due.sort((left, right) => compare(left.dueOn, right.dueOn) || compare(left.key, right.key));
    return {
      kind: 'ready',
      keys: due.slice(0, MAX_DUE_CARDS).map(card => card.key),
      additionalDueInCandidates: Math.max(0, due.length - MAX_DUE_CARDS),
    };
  } catch { return invalid; }
}
