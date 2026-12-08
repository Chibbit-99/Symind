import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../scripts/byok-offline-check.mjs', import.meta.url));
const fakeSecret = 'fixture-environment-secret-not-reported';
const run = (setup: string, ...args: string[]) => spawnSync(process.execPath, [
  '--import', `data:text/javascript,${encodeURIComponent(setup)}`, entry, ...args,
], {
  encoding: 'utf8', timeout: 10_000,
  env: { SystemRoot: process.env.SystemRoot, OPENAI_API_KEY: fakeSecret, ANTHROPIC_API_KEY: fakeSecret },
  input: 'fixture-stdin-not-reported',
});

test('offline CLI composes both protocols and emits only fixed outcomes without attempting network work', () => {
  const result = run(`
    import net from 'node:net';
    import dns from 'node:dns';
    import tls from 'node:tls';
    import http from 'node:http';
    import https from 'node:https';
    import { syncBuiltinESMExports } from 'node:module';
    const stop = () => {
      console.error('unexpected-network-attempt');
      throw new Error('network-not-reported');
    };
    Object.assign(globalThis, { fetch: stop, WebSocket: stop });
    net.Socket.prototype.connect = stop;
    dns.lookup = dns.resolve = dns.promises.lookup = dns.promises.resolve = stop;
    tls.connect = http.request = http.get = https.request = https.get = stop;
    syncBuiltinESMExports();
  `);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  const prefix = 'Offline synthetic fixtures only; no credentials, requests, or provider availability checks.';
  const rows = ['custom URL and output cap: matched', 'plain text: accepted', 'tool response: unsupported-response',
    'output limit: truncated', 'non-JSON success: invalid-envelope', 'redirect: rejected', 'credential rejected: rejected',
    'rate limit: rate-limited', 'temporary failure: unavailable'];
  assert.deepEqual(result.stdout.trimEnd().split('\n'), [
    prefix, ...['OpenAI Chat Completions', 'Anthropic Messages'].flatMap(name => rows.map(row => `${name} | ${row}`)),
    'No live compatibility, free-tier eligibility, or safe credential transport verified.',
  ]);
  assert.doesNotMatch(result.stdout, /not-reported|diagnostic\.example/);
});

test('offline CLI refuses arguments and suppresses raw internal errors with no partial report', () => {
  const wrongUsage = run('', '--api-key', fakeSecret);
  assert.equal(wrongUsage.status, 2);
  assert.equal(wrongUsage.stdout, '');
  assert.equal(wrongUsage.stderr, 'This offline check takes no arguments or credentials.\n');
  const failure = run(`globalThis.TextEncoder = class { constructor() { throw new Error('${fakeSecret}'); } };`);
  assert.equal(failure.status, 1);
  assert.equal(failure.stdout, '');
  assert.equal(failure.stderr, 'Offline synthetic BYOK check did not pass.\n');
});
