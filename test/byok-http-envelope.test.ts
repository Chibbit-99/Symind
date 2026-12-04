import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeByokTextEnvelope, encodeByokTextRequest } from '../apps/worker/src/byok-http-envelope.ts';
import { parseByokProfile } from '../apps/worker/src/byok-profile.ts';
import { buildByokTextBody } from '../apps/worker/src/byok-text-protocol.ts';

const openai = 'openai-chat-completions';
const anthropic = 'anthropic-messages';
const protocols = [openai, anthropic] as const;
const marker = 'PRIVATE_SYNTHETIC_MARKER_NOT_A_KEY';
const modelId = 'vendor/Synthetic-MODEL';
const json = 'application/json';
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value));

function body(protocol: typeof openai | typeof anthropic, text: unknown, field?: unknown) {
  const parsed = parseByokProfile({ protocol, modelId, baseUrl: 'https://gateway.example/client/v4/accounts/synthetic/ai/v1' });
  assert(parsed.ok);
  return buildByokTextBody(parsed.profile, text, 12, field);
}

const chat = (content: string, finish_reason = 'stop', extra = {}) => ({
  object: 'chat.completion',
  choices: [{ index: 0, finish_reason, message: { role: 'assistant', content, ...extra } }],
});
const message = (content: unknown, stop_reason = 'end_turn') => ({ type: 'message', role: 'assistant', stop_reason, content });
const block = (text: string) => ({ type: 'text', text });

test('serializes only built text bodies as bounded UTF-8 without sending anything', context => {
  const fetch = context.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network use.'); });
  const input = '  Synthetic <text> 日本語 🌱\n';
  for (const protocol of protocols) {
    const built = body(protocol, input);
    assert(built.ok);
    // Extra properties or a serialization hook cannot leak into the outgoing body.
    Object.assign(built.value, { credential: marker, toJSON: () => { throw new Error(marker); } });
    const encoded = encodeByokTextRequest(built);
    assert(encoded.ok);
    const text = decoder.decode(encoded.bytes);
    assert.deepEqual(JSON.parse(text), {
      model: modelId, stream: false, messages: [{ role: 'user', content: input }],
      ...(protocol === openai ? { max_completion_tokens: 12 } : { max_tokens: 12 }),
    });
    assert(!text.includes(marker));
    assert(encoded.bytes.length > text.length);
  }
  assert.deepEqual(encodeByokTextRequest(body(openai, '  ')), { ok: false, code: 'invalid-text' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('preserves one explicitly selected Chat cap at the encoding boundary', context => {
  const fetch = context.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network use.'); });
  const input = '  Synthetic text 日本語 🌱\n';
  const explicit = body(openai, input, 'max_tokens');
  const encoded = encodeByokTextRequest(explicit);
  assert(encoded.ok);
  assert.deepEqual(JSON.parse(decoder.decode(encoded.bytes)), {
    model: modelId, stream: false, messages: [{ role: 'user', content: input }], max_tokens: 12,
  });
  assert(explicit.ok);
  Object.assign(explicit.value, { max_completion_tokens: 12 });
  assert.deepEqual(encodeByokTextRequest(explicit), { ok: false, code: 'invalid-request' });
  assert.deepEqual(encodeByokTextRequest(body(anthropic, input, 'max_completion_tokens')),
    { ok: false, code: 'invalid-request' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('encoded request size counts JSON escaping, with an inclusive 16 KiB limit', () => {
  for (const [protocol, field] of [[openai, undefined], [openai, 'max_tokens'], [anthropic, undefined]] as const) {
    const baseline = encodeByokTextRequest(body(protocol, 'x', field));
    assert(baseline.ok);
    const room = 16 * 1024 - baseline.bytes.length + 1;
    const escaped = '\u0000'.repeat(Math.floor(room / 6)) + 'x'.repeat(room % 6);
    assert(escaped.length < 4096);
    const exact = encodeByokTextRequest(body(protocol, escaped, field));
    assert(exact.ok);
    assert.equal(exact.bytes.length, 16 * 1024);
    assert.deepEqual(encodeByokTextRequest(body(protocol, escaped + 'x', field)), { ok: false, code: 'too-large' });
  }
});

test('accepts only the bounded JSON envelope and preserves each provider’s complete text subset', () => {
  const text = ' Synthetic literal <b> and 日本語 🌱 ';
  assert.deepEqual(decodeByokTextEnvelope(openai, 200, json, bytes(chat(text))), { ok: true, value: text });
  assert.deepEqual(decodeByokTextEnvelope(anthropic, 200, 'Application/JSON; charset="UTF-8"',
    bytes(message([block(' Synthetic literal <b> and '), block('日本語 🌱 ')]))), { ok: true, value: text });
  assert.deepEqual(decodeByokTextEnvelope(openai, 200, json, bytes(message([block(text)]))),
    { ok: false, code: 'invalid-response' });

  const encoded = bytes(chat(text));
  const exactly = new Uint8Array(64 * 1024).fill(0x20);
  exactly.set(encoded);
  assert.deepEqual(decodeByokTextEnvelope(openai, 200, json, exactly), { ok: true, value: text });
  const oversized = new Uint8Array(exactly.length + 1);
  assert.deepEqual(decodeByokTextEnvelope(openai, 200, json, oversized), { ok: false, code: 'too-large' });
  Object.defineProperty(oversized, 'byteLength', { value: 1 });
  assert.deepEqual(decodeByokTextEnvelope(openai, 200, json, oversized), { ok: false, code: 'too-large' });
});

test('rejects malformed UTF-8/JSON and unapproved MIME without echoing input', () => {
  const badUtf8 = new Uint8Array([0xc3, 0x28, ...encoder.encode(marker)]);
  const malformed = encoder.encode(`{"invalid":"${marker}"`);
  const existing = bytes(chat(marker));
  for (const [mime, packet] of [
    [json, badUtf8], [json, malformed], [json, new Uint8Array([0xef, 0xbb, 0xbf, ...existing])],
    ['text/event-stream', existing], ['application/problem+json', existing], ['application/json\r\n', existing],
    ['application/json; charset=iso-8859-1', existing], ['application/json; stream=true', existing],
    [null, existing], [json, 'not bytes'], [json, new Uint8Array(0)],
  ] as const) {
    const reply = decodeByokTextEnvelope(openai, 200, mime, packet);
    assert.deepEqual(reply, { ok: false, code: 'invalid-envelope' });
    assert(!JSON.stringify(reply).includes(marker));
  }
});

test('maps failures and rejects redirects without even inspecting their error bodies', () => {
  const uninspectable = new Proxy(new Uint8Array(), {
    getPrototypeOf() { assert.fail('A non-success status must not inspect the reply bytes.'); },
  });
  const outcomes = new Map<number, string>([
    [301, 'rejected'], [307, 'rejected'], [308, 'rejected'], [401, 'rejected'], [403, 'rejected'],
    [429, 'rate-limited'], [502, 'unavailable'], [503, 'unavailable'], [529, 'unavailable'],
  ]);
  for (const protocol of protocols) {
    for (const [status, code] of outcomes) {
      const reply = decodeByokTextEnvelope(protocol, status, marker, uninspectable);
      assert.deepEqual(reply, { ok: false, code });
      assert(!JSON.stringify(reply).includes(marker));
    }
  }
  for (const status of ['200', 0, 200.1, 999, null]) {
    assert.deepEqual(decodeByokTextEnvelope(openai, status, json, bytes(chat(marker))),
      { ok: false, code: 'invalid-envelope' });
  }
});

test('keeps 429 neutral for different synthetic causes without granting a retry', () => {
  for (const cause of ['synthetic-allocation-empty', 'synthetic-capacity-busy']) {
    for (const protocol of protocols) {
      assert.deepEqual(decodeByokTextEnvelope(protocol, 429, json, bytes({ cause, hint: marker })),
        { ok: false, code: 'rate-limited' });
    }
  }
});

test('keeps refusal, truncation and unsupported-reply results fixed through the envelope', () => {
  const unsupported = { type: 'tool_use', input: { value: marker } };
  const scenarios = [
    [openai, chat(marker, 'content_filter'), 'refused'],
    [openai, chat(marker, 'length'), 'truncated'],
    [openai, chat(marker, 'stop', { tool_calls: [unsupported] }), 'unsupported-response'],
    [anthropic, message([block(marker)], 'refusal'), 'refused'],
    [anthropic, message([block(marker)], 'max_tokens'), 'truncated'],
    [anthropic, message([unsupported]), 'unsupported-response'],
  ] as const;
  for (const [protocol, payload, code] of scenarios) {
    const reply = decodeByokTextEnvelope(protocol, 200, json, bytes(payload));
    assert.deepEqual(reply, { ok: false, code });
    assert(!JSON.stringify(reply).includes(marker));
  }
});
