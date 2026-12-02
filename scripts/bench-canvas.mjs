// Local regression benchmark only. No network, school records, secrets or cloud resources.
import { threadCpuUsage } from 'node:process';
import { canvasCachePayload, prioritizeCanvasRecords } from '../apps/worker/src/canvas-cache.ts';
import { sealCanvasUrl } from '../apps/worker/src/canvas-config.ts';
import { movedDeadlines, readCanvasSnapshot } from '../apps/worker/src/canvas-snapshot.ts';

const origin = 'https://symind-fixture.instructure.com';
const env = { CANVAS_ORIGIN: origin, CONNECTOR_ENCRYPTION_KEY: Buffer.alloc(32, 21).toString('base64url') };
const sealed = await sealCanvasUrl(`${origin}/feeds/calendars/synthetic-config_123456.ics`, env);
if (!sealed) throw new Error('Could not create synthetic configuration.');
const now = Date.parse('2027-03-10T00:00:00Z');
const zone = 'Australia/Sydney';

function fixture(count, moved, distinct) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Symind//Synthetic benchmark//EN'];
  for (let i = 1; i <= count; i++) {
    const day = String(1 + ((i + Number(moved && i % 5 === 0)) % 28)).padStart(2, '0');
    const minute = distinct ? String(Math.floor(i / 28)).padStart(2, '0') : '00';
    const due = i % 4 === 0 ? `DTSTART;VALUE=DATE:202703${day}` : `DTSTART:202703${day}T12${minute}00Z`;
    lines.push('BEGIN:VEVENT', `UID:event-assignment-${i}`, 'SEQUENCE:0', due,
      `SUMMARY:Chemistry Lab ${i}\u00a0(synthetic)`, 'DESCRIPTION:Synthetic calendar description;',
      ' folded once to represent common calendar feed formatting. No real student data.',
      `URL:${origin}/calendar?include_contexts=course_5&month=03&year=2027#assignment_${i}`, 'END:VEVENT');
  }
  return `${lines.join('\r\n')}\r\nEND:VCALENDAR\r\n`;
}

function quantiles(values) {
  values.sort((a, b) => a - b);
  return { medianMs: +values[Math.floor(values.length * .5)].toFixed(2), p95Ms: +values[Math.ceil(values.length * .95) - 1].toFixed(2) };
}

for (const [count, distinct] of [[50, false], [250, false], [500, false], [1000, false], [1000, true]]) {
  const parse = feed => readCanvasSnapshot(sealed, env, async () =>
    new Response(feed, { headers: { 'Content-Type': 'text/calendar' } }));
  const baseline = await parse(fixture(count, false, distinct));
  if (!baseline.ok || baseline.records.length !== count) throw new Error('Synthetic baseline incomplete.');
  const previous = JSON.parse(canvasCachePayload(baseline.records, now, zone));
  const updated = fixture(count, true, distinct);
  const fetchParse = [];
  const projectDiff = [];
  const total = [];
  for (let i = 0; i < 32; i++) {
    const start = threadCpuUsage();
    const parsed = await parse(updated);
    const parseCpu = threadCpuUsage(start);
    const project = threadCpuUsage();
    if (!parsed.ok || parsed.records.length !== count) throw new Error('Synthetic update incomplete.');
    const payload = canvasCachePayload(parsed.records, now, zone);
    const notices = prioritizeCanvasRecords(movedDeadlines(previous, parsed.records), now, zone);
    if (!payload || !notices.length) throw new Error('Synthetic update produced no change.');
    const projectCpu = threadCpuUsage(project);
    if (i < 8) continue;
    const parseMs = (parseCpu.user + parseCpu.system) / 1000;
    const projectMs = (projectCpu.user + projectCpu.system) / 1000;
    fetchParse.push(parseMs);
    projectDiff.push(projectMs);
    total.push(parseMs + projectMs);
  }
  console.log(JSON.stringify({ entries: count, uniqueMinutes: distinct, bytes: Buffer.byteLength(updated),
    readAndParse: quantiles(fetchParse), projectAndDiff: quantiles(projectDiff), total: quantiles(total) }));
}
