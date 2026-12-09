/**
 * Version 1 passive wire contract for an owner-reviewed, read-only browser job.
 * This module neither authorizes a job nor accesses a browser, network or disk.
 */
export type BrowserJobAction = 'open' | 'inspect';
export type BrowserJobPolicy = Readonly<{
  version: 1;
  jobId: string;
  objective: string;
  startUrl: string;
  allowedOrigins: readonly string[];
  allowedActions: readonly BrowserJobAction[];
  timeLimitMs: number;
  stepLimit: number;
}>;

export type BrowserJobCheckpoint = Readonly<{ url: string; stepsCompleted: number }>;
export type BrowserJobFact = Readonly<{ text: string; sourceUrl: string }>;
export type BrowserJobStatus =
  | Readonly<{ kind: 'queued' }>
  | Readonly<{ kind: 'running'; runner: 'cloud' | 'local'; checkpoint: BrowserJobCheckpoint | null }>
  | Readonly<{ kind: 'waiting-for-device' | 'stopped' | 'timed-out' | 'failed'; checkpoint: BrowserJobCheckpoint | null }>
  | Readonly<{ kind: 'needs-owner'; reason: 'sign-in' | 'consent'; checkpoint: BrowserJobCheckpoint | null }>
  | Readonly<{ kind: 'completed'; checkpoint: BrowserJobCheckpoint; facts: readonly BrowserJobFact[] }>;
export type BrowserJobReport = Readonly<{ version: 1; jobId: string; status: BrowserJobStatus }>;

const OBJECTIVE_MAX = 240;
const URL_MAX = 1024;
const ORIGIN_MAX = 4;
const TIME_MAX = 120_000;
const STEPS_MAX = 20;
const FACTS_MAX = 8;
const FACT_TEXT_MAX = 500;

function fields(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== 'object' || !value || Array.isArray(value)) return null;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  if (Reflect.ownKeys(value).length !== keys.length) return null;
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const entry = Object.getOwnPropertyDescriptor(value, key);
    if (!entry || !entry.enumerable || !('value' in entry)) return null;
    result[key] = entry.value;
  }
  return result;
}

function list<T>(value: unknown, max: number, item: (input: unknown) => T | null): T[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > max ||
      Reflect.ownKeys(value).length !== value.length + 1) return null;
  const parsed: T[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(value, i);
    if (!entry || !entry.enumerable || !('value' in entry)) return null;
    const decoded = item(entry.value);
    if (decoded === null) return null;
    parsed.push(decoded);
  }
  return parsed;
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function plainText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max &&
    value === value.trim() && !/[\p{Cc}\p{Cs}]/u.test(value);
}

// A strict syntactic subset, not a public-address check: no DNS is consulted.
// A runner must separately authorize each action and scope every navigation.
function httpsUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > URL_MAX || !value.startsWith('https://') ||
      /[?#\\\s\p{Cc}\p{Cs}]/u.test(value)) return null;
  try {
    const url = new URL(value);
    const labels = url.hostname.split('.');
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        (url.href !== value && url.origin !== value) || labels.length < 2 ||
        labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
        !/^[a-z]/.test(labels.at(-1) ?? '') || /(?:^|\.)(?:localhost|local|internal)$/.test(url.hostname)) return null;
    return url;
  } catch { return null; }
}

function approvedUrl(value: unknown, allowed: readonly string[]): string | null {
  const url = httpsUrl(value);
  return url && allowed.includes(url.origin) ? url.href : null;
}

const origin = (value: unknown) => {
  const url = httpsUrl(value);
  return url && url.origin === value ? url.origin : null;
};
const action = (value: unknown): BrowserJobAction | null => value === 'open' || value === 'inspect' ? value : null;

export function parseBrowserJobPolicy(value: unknown): BrowserJobPolicy | null {
  const row = fields(value, ['version', 'jobId', 'objective', 'startUrl', 'allowedOrigins', 'allowedActions',
    'timeLimitMs', 'stepLimit']);
  if (!row || row.version !== 1 || typeof row.jobId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(row.jobId) ||
      !plainText(row.objective, OBJECTIVE_MAX) || !integer(row.timeLimitMs, 1, TIME_MAX) ||
      !integer(row.stepLimit, 1, STEPS_MAX)) return null;
  const allowedOrigins = list(row.allowedOrigins, ORIGIN_MAX, origin);
  const allowedActions = list(row.allowedActions, 2, action);
  if (!allowedOrigins || new Set(allowedOrigins).size !== allowedOrigins.length || !allowedActions ||
      new Set(allowedActions).size !== allowedActions.length || !allowedActions.includes('open')) return null;
  const startUrl = approvedUrl(row.startUrl, allowedOrigins);
  if (!startUrl) return null;
  return Object.freeze({ version: 1 as const, jobId: row.jobId, objective: row.objective, startUrl,
    allowedOrigins: Object.freeze(allowedOrigins), allowedActions: Object.freeze(allowedActions),
    timeLimitMs: row.timeLimitMs, stepLimit: row.stepLimit });
}

function status(value: unknown, policy: BrowserJobPolicy): BrowserJobStatus | null {
  const kind: unknown = value && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, 'kind')?.value : null;
  if (kind === 'queued') return fields(value, ['kind']) ? { kind } : null;
  const common = ['kind', 'checkpoint'];
  const keys = kind === 'running' ? [...common, 'runner'] : kind === 'needs-owner' ? [...common, 'reason'] :
    kind === 'completed' ? [...common, 'facts'] : common;
  const row = fields(value, keys);
  if (!row) return null;
  let checkpoint: BrowserJobCheckpoint | null = null;
  if (row.checkpoint !== null) {
    const entry = fields(row.checkpoint, ['url', 'stepsCompleted']);
    if (!entry || !integer(entry.stepsCompleted, 1, policy.stepLimit)) return null;
    const url = approvedUrl(entry.url, policy.allowedOrigins);
    if (!url) return null;
    checkpoint = { url, stepsCompleted: entry.stepsCompleted };
  }
  if (kind === 'running') {
    return row.runner === 'cloud' || row.runner === 'local' ? { kind, runner: row.runner, checkpoint } : null;
  }
  if (kind === 'needs-owner') {
    return row.reason === 'sign-in' || row.reason === 'consent' ? { kind, reason: row.reason, checkpoint } : null;
  }
  if (kind === 'completed') {
    if (!checkpoint || !policy.allowedActions.includes('inspect')) return null;
    const facts = list(row.facts, FACTS_MAX, input => {
      const entry = fields(input, ['text', 'sourceUrl']);
      if (!entry || !plainText(entry.text, FACT_TEXT_MAX)) return null;
      const sourceUrl = approvedUrl(entry.sourceUrl, policy.allowedOrigins);
      return sourceUrl ? { text: entry.text, sourceUrl } : null;
    });
    return facts ? { kind, checkpoint, facts } : null;
  }
  return kind === 'waiting-for-device' || kind === 'stopped' || kind === 'timed-out' || kind === 'failed'
    ? { kind, checkpoint } : null;
}

/** Parse runner observations only against a separately supplied owner-reviewed policy. */
export function parseBrowserJobReport(value: unknown, policy: BrowserJobPolicy): BrowserJobReport | null {
  const reviewed = parseBrowserJobPolicy(policy);
  const row = fields(value, ['version', 'jobId', 'status']);
  if (!reviewed || !row || row.version !== 1 || row.jobId !== reviewed.jobId) return null;
  const observation = status(row.status, reviewed);
  return observation ? { version: 1, jobId: reviewed.jobId, status: observation } : null;
}
