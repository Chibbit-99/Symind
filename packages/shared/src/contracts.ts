export type Health = { service: 'symind'; status: 'ok'; phase: 'foundation' };
export type ApiError = { error: string };

export function isHealth(value: unknown): value is Health {
  return typeof value === 'object' && value !== null &&
    'service' in value && value.service === 'symind' &&
    'status' in value && value.status === 'ok' &&
    'phase' in value && value.phase === 'foundation';
}

export type InboxEntry = {
  id: string;
  title: string;
  createdAt: number;
  readAt: number | null;
  sourceUrl: string | null;
};

export type InboxPage = { entries: InboxEntry[]; nextBefore: string | null };

export type CanvasToday = {
  state: 'disconnected' | 'waiting' | 'current' | 'failed' | 'capacity' | 'overdue' | 'paused';
  lastSuccess: number | null;
  nextCheckAt: number | null;
  timeZone: string;
  deadlines: { title: string; due: { kind: 'date' | 'instant'; value: string }; sourceUrl: string | null }[];
};
