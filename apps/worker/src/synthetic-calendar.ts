import type { CanvasEnv } from './canvas-config.ts';

export const REHEARSAL_ORIGIN = 'https://symind-fixture.instructure.com';
export const REHEARSAL_FEED = `${REHEARSAL_ORIGIN}/feeds/calendars/synthetic-only_123456.ics`;
const day = 86_400_000;
export type RehearsalEnv = CanvasEnv & { SYMIND_SYNTHETIC_SWITCH_AT?: string };

export function rehearsalWindow(value: string | undefined) {
  if (!value || !/^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:00Z$/.test(value)) return null;
  const switchAt = Date.parse(value);
  if (!Number.isFinite(switchAt) || new Date(switchAt).toISOString() !== value.replace('Z', '.000Z')) return null;
  return { startsAt: switchAt - day, switchAt, endsAt: switchAt + 2 * day };
}

export function rehearsalEnv(env: RehearsalEnv, now: number): RehearsalEnv {
  const window = rehearsalWindow(env.SYMIND_SYNTHETIC_SWITCH_AT);
  const live = window && now >= window.startsAt && now < window.endsAt && env.CANVAS_SCHEDULE_ENABLED === '1';
  return { ...env, CANVAS_ORIGIN: REHEARSAL_ORIGIN, CANVAS_SCHEDULE_ENABLED: live ? '1' : '0' };
}

export function syntheticTransport(switchAt: number, planned: number) {
  // Pick the same variant when the same occurrence retries, regardless of wall time.
  // This transport never calls global fetch and never uses a real school.
  return async (destination: string) => {
    if (destination !== REHEARSAL_FEED) return new Response(null, { status: 404 });
    const moved = planned >= switchAt;
    const date = new Date(switchAt + (moved ? 3 : 2) * day);
    const civil = date.toISOString().slice(0, 10).replaceAll('-', '');
    const params = new URLSearchParams({
      month: civil.slice(4, 6), year: civil.slice(0, 4), include_contexts: 'course_5',
    });
    const extra = Array.from({ length: 47 }, (_, index) => {
      const id = 100 + index;
      const dayText = new Date(switchAt + (2 + index % 7) * day).toISOString().slice(0, 10).replaceAll('-', '');
      const zone = ['Australia/Sydney', 'America/New_York', 'Pacific/Auckland', 'Europe/London'][index];
      const due = zone ? `DTSTART;TZID=${zone}:${dayText}T120000` : `DTSTART:${dayText}T${String(index % 24).padStart(2, '0')}0000Z`;
      return ['BEGIN:VEVENT', `UID:event-assignment-${id}`, 'SEQUENCE:0',
        index >= 24 ? `DTSTART;VALUE=DATE:${dayText}` : due,
        `SUMMARY:Synthetic assignment ${id}`,
        'DESCRIPTION:Generated Cloudflare measurement fixture. No personal or school data.',
        `URL:${REHEARSAL_ORIGIN}/calendar#assignment_${id}`, 'END:VEVENT'].join('\r\n');
    });
    const feed = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Symind//Synthetic Cloudflare rehearsal//EN',
      'BEGIN:VEVENT', 'UID:event-assignment-41', 'SEQUENCE:0', `DTSTART;VALUE=DATE:${civil}`,
      'SUMMARY:Synthetic chemistry notes (no school data)',
      `URL:${REHEARSAL_ORIGIN}/calendar?${params}#assignment_41`,
      'END:VEVENT', ...extra, 'END:VCALENDAR', ''].join('\r\n');
    return new Response(feed, { headers: { 'Content-Type': 'text/calendar' } });
  };
}
