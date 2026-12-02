import assert from 'node:assert/strict';
import test from 'node:test';
import { canvasOrigin, canvasFeedUrl, sealCanvasUrl, unsealCanvasUrl } from '../apps/worker/src/canvas-config.ts';

const origin = 'https://symind-fixture.instructure.com';
const url = `${origin}/feeds/calendars/synthetic-fixture_123456.ics`;
const env = { CANVAS_ORIGIN: origin, CONNECTOR_ENCRYPTION_KEY: Buffer.alloc(32, 21).toString('base64url') };

test('only the configured hosted Canvas origin and literal calendar feed path are accepted', () => {
  assert.equal(canvasOrigin(origin), origin);
  assert.equal(canvasFeedUrl(url, origin), url);
  for (const invalid of [`${origin}/`, `${origin}:443`, 'https://instructure.com',
    'https://school.example.test', `${origin}\n`, 'http://school.instructure.com']) assert.equal(canvasOrigin(invalid), null);
  for (const invalid of [
    url.replace('symind-fixture', 'other-school'), url.replace('https:', 'http:'), `${url}?x=1`,
    `${url}#item`, `${url}\n`, url.replace('/feeds', '/extra/../feeds'),
    url.replace('/calendars/', '/calendars/%41'), url.replace('.com/', '.com:443/'),
    url.replace('https://', 'https://owner@'), url.replace('.ics', '.atom'),
  ]) assert.equal(canvasFeedUrl(invalid, origin), null);
  assert.equal(canvasFeedUrl('https://127.0.0.1/feeds/calendars/synthetic-fixture_123456.ics', 'https://127.0.0.1'), null);
});

test('encrypted URLs are randomized, authenticated, and checked against the current origin', async () => {
  const first = await sealCanvasUrl(url, env);
  const second = await sealCanvasUrl(url, env);
  assert.ok(first && second);
  assert.notEqual(first, second);
  assert.equal(first.startsWith('v1.'), true);
  assert.equal(first.includes('synthetic-fixture'), false);
  assert.equal(await unsealCanvasUrl(first, env), url);
  assert.equal(await unsealCanvasUrl(first, { ...env, CANVAS_ORIGIN: 'https://new-school.instructure.com' }), null);
  assert.equal(await unsealCanvasUrl(first, { ...env, CONNECTOR_ENCRYPTION_KEY: Buffer.alloc(32, 11).toString('base64url') }), null);
  assert.equal(await unsealCanvasUrl(`v2.${first.slice(3)}`, env), null);
  const [v, iv, sealed] = first.split('.');
  const tampered = `${v}.${iv}.${sealed[0] === 'A' ? 'B' : 'A'}${sealed.slice(1)}`;
  assert.equal(await unsealCanvasUrl(tampered, env), null);
  assert.equal(await sealCanvasUrl(url, { ...env, OWNER_ACCESS_TOKEN: env.CONNECTOR_ENCRYPTION_KEY }), null);
});
