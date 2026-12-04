import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BYOK_RESPONSE_BYTE_LIMIT, decodeByokTextEnvelope } from '../apps/worker/src/byok-http-envelope.ts';
import { collectByokResponseBytes } from '../apps/worker/src/byok-response-bytes.ts';

const marker = 'SYNTHETIC_PRIVATE_MARKER_NOT_A_KEY';
const encoder = new TextEncoder();
const signal = () => new AbortController().signal;

function streamFrom(chunks: readonly unknown[]) {
  let pulls = 0;
  const cancelled: unknown[] = [];
  const stream = new ReadableStream({
    pull(controller) {
      if (pulls === chunks.length) { controller.close(); return; }
      controller.enqueue(chunks[pulls++]);
    },
    cancel(reason) { cancelled.push(reason); },
  }, { highWaterMark: 0 });
  return { stream, cancelled, pulls: () => pulls };
}

test('reads and copies exactly 64 KiB across chunks, releases the lock and leaves a clean EOF alone', async () => {
  const first = new Uint8Array(BYOK_RESPONSE_BYTE_LIMIT / 2).fill(0x51);
  const second = new Uint8Array(BYOK_RESPONSE_BYTE_LIMIT / 2).fill(0x5a);
  const sliced = second.subarray(1);
  const { stream, cancelled } = streamFrom([first, sliced, second.subarray(0, 1)]);
  const result = await collectByokResponseBytes(stream, signal());
  assert(result.ok);
  assert.equal(result.bytes.length, BYOK_RESPONSE_BYTE_LIMIT);
  assert.equal(result.bytes[0], 0x51);
  assert.equal(result.bytes.at(-1), 0x5a);
  first[0] = 0;
  assert.equal(result.bytes[0], 0x51);
  assert.equal(stream.locked, false);
  assert.deepEqual(cancelled, []);
});

test('checks intrinsic cumulative size and cancels before reading beyond the offending chunk', async () => {
  const oversized = new Uint8Array(BYOK_RESPONSE_BYTE_LIMIT + 1);
  Object.defineProperty(oversized, 'byteLength', { value: 1 });
  for (const [input, expectedPulls] of [
    [[oversized, 'must not read further'], 1],
    [[new Uint8Array(BYOK_RESPONSE_BYTE_LIMIT), Uint8Array.of(4), 'must not read further'], 2],
  ] as const) {
    const { stream, cancelled, pulls } = streamFrom(input);
    assert.deepEqual(await collectByokResponseBytes(stream, signal()), { ok: false, code: 'too-large' });
    assert.equal(pulls(), expectedPulls);
    assert.deepEqual(cancelled, [undefined]);
    assert.equal(stream.locked, false);
  }
});

test('rejects zero-sized, non-byte and fabricated chunks, and bounds one-byte progress loops', async () => {
  for (const chunk of ['', marker, new Uint16Array(1), new Uint8Array(0), Object.create(Uint8Array.prototype)]) {
    const { stream, cancelled } = streamFrom([Uint8Array.of(1), chunk]);
    const result = await collectByokResponseBytes(stream, signal());
    assert.deepEqual(result, { ok: false, code: 'invalid-chunk' });
    assert(!JSON.stringify(result).includes(marker));
    assert.deepEqual(cancelled, [undefined]);
    assert.equal(stream.locked, false);
  }
  const bytes = Uint8Array.of(7);
  const full = streamFrom(Array.from({ length: 1024 }, () => bytes));
  assert.deepEqual(await collectByokResponseBytes(full.stream, signal()), { ok: true, bytes: new Uint8Array(1024).fill(7) });
  const over = streamFrom(Array.from({ length: 1026 }, () => bytes));
  assert.deepEqual(await collectByokResponseBytes(over.stream, signal()), { ok: false, code: 'too-many-chunks' });
  assert.equal(over.pulls(), 1025);
  assert.deepEqual(over.cancelled, [undefined]);
  assert.equal(over.stream.locked, false);
});

test('an already aborted reader cancels without pulling, and pending abort does not await source cancellation', { timeout: 3000 }, async () => {
  const early = streamFrom([Uint8Array.of(1)]);
  const earlyAbort = new AbortController();
  earlyAbort.abort(marker);
  assert.deepEqual(await collectByokResponseBytes(early.stream, earlyAbort.signal), { ok: false, code: 'aborted' });
  assert.equal(early.pulls(), 0);
  assert.deepEqual(early.cancelled, [undefined]);
  assert.equal(early.stream.locked, false);

  const started = Promise.withResolvers<void>();
  const heldPull = Promise.withResolvers<void>();
  const heldCancel = Promise.withResolvers<void>();
  const controller = new AbortController();
  const cancelled: unknown[] = [];
  const stream = new ReadableStream({
    pull() { started.resolve(); return heldPull.promise; },
    cancel(reason) { cancelled.push(reason); return heldCancel.promise; },
  }, { highWaterMark: 0 });
  try {
    const task = collectByokResponseBytes(stream, controller.signal);
    await started.promise;
    controller.abort(new Error(marker));
    assert.deepEqual(await task, { ok: false, code: 'aborted' });
    assert.deepEqual(cancelled, [undefined]);
    assert.equal(stream.locked, false);
    heldCancel.reject(new Error(marker));
  } finally {
    heldCancel.resolve();
    heldPull.resolve();
  }
});

test('source errors and locked streams return only a fixed code', async () => {
  const broken = new ReadableStream({
    pull(controller) { controller.error(new Error(marker)); },
  }, { highWaterMark: 0 });
  const failed = await collectByokResponseBytes(broken, signal());
  assert.deepEqual(failed, { ok: false, code: 'stream-error' });
  assert(!JSON.stringify(failed).includes(marker));
  assert.equal(broken.locked, false);

  const locked = streamFrom([Uint8Array.of(1)]);
  const elsewhere = locked.stream.getReader();
  try {
    assert.deepEqual(await collectByokResponseBytes(locked.stream, signal()), { ok: false, code: 'stream-error' });
    assert(locked.stream.locked);
    assert.deepEqual(locked.cancelled, []);
  } finally { elsewhere.releaseLock(); }
});

test('feeds the unchanged envelope with exact synthetic bytes for both protocols, including split UTF-8', async context => {
  const fetch = context.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network call.'); });
  const answer = 'Synthetic 日本語 🌱';
  const profiles = [
    ['openai-chat-completions', { object: 'chat.completion',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: answer } }] }],
    ['anthropic-messages', { type: 'message', role: 'assistant', stop_reason: 'end_turn',
      content: [{ type: 'text', text: answer }] }],
  ] as const;
  for (const [protocol, packet] of profiles) {
    const bytes = encoder.encode(JSON.stringify(packet));
    const portions = Array.from(bytes, byte => Uint8Array.of(byte));
    const { stream, cancelled } = streamFrom(portions);
    const collected = await collectByokResponseBytes(stream, signal());
    assert(collected.ok);
    assert.deepEqual(collected.bytes, bytes);
    assert.deepEqual(decodeByokTextEnvelope(protocol, 200, 'application/json', collected.bytes), { ok: true, value: answer });
    assert.deepEqual(cancelled, []);
  }
  assert.equal(fetch.mock.callCount(), 0);
});
