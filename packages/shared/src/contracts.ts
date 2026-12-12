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
  /** Scheduled instant of the linked completed Canvas check, when available. */
  canvasCheckScheduledAt?: number;
};

export type InboxPage = { entries: InboxEntry[]; nextBefore: string | null };

// A read adapter reports observations, not account authorization, scheduling decisions, or provider credentials.
export type ConnectorReadObservation<SourceId extends string, Entry> = {
  sourceId: SourceId;
  attemptedAt: number | null;
  lastSuccess: number | null;
  outcome: 'waiting' | 'available' | 'failed' | 'capacity';
  records: Entry[];
};

export type CanvasToday = {
  // Legacy data/freshness status: 'paused' can mean retained data with no
  // next occurrence. Only schedule describes whether the owner paused it.
  state: 'disconnected' | 'waiting' | 'current' | 'failed' | 'source_limited' | 'capacity' | 'overdue' | 'paused';
  schedule: 'unscheduled' | 'paused' | 'held' | 'armed';
  lastSuccess: number | null;
  nextCheckAt: number | null;
  timeZone: string;
  deadlines: { title: string; due: { kind: 'date' | 'instant'; value: string }; sourceUrl: string | null }[];
};

export const canvasRunLabels = {
  queued: 'Queued',
  started: 'Started',
  superseded: 'Superseded by a schedule or connection change',
  baseline: 'First snapshot saved',
  quiet: 'No deadline changes',
  updated: 'Deadline update added to Inbox',
  capacity: 'Calendar exceeds the pilot limit',
  source_failed: 'Canvas refresh failed',
  dispatch_expired: 'Check could not start or finish in time',
  workflow_failed: 'Scheduled check did not finish',
  skipped: 'Skipped',
  completed: 'Completed',
} as const;

export type CanvasActivityEntry = {
  scheduledAt: number;
  finishedAt: number | null;
  outcome: keyof typeof canvasRunLabels;
};
