import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseByokProfile } from '../apps/worker/src/byok-profile.ts';
import { buildByokTextBody, decodeByokTextReply } from '../apps/worker/src/byok-text-protocol.ts';

const openai = 'openai-chat-completions';
const anthropic = 'anthropic-messages';
const modelId = 'vendor/Test-Model:synthetic';
const marker = 'synthetic fixture, not a credential';

function profile(protocol: typeof openai | typeof anthropic) {
  const parsed = parseByokProfile({ protocol, baseUrl: 'https://gateway.example/test/v1', modelId });
  assert(parsed.ok);
  return parsed.profile;
}

function chat(content: unknown, finish_reason = 'stop', extra: Record<string, unknown> = {}) {
  return { object: 'chat.completion', choices: [{ index: 0, finish_reason,
    message: { role: 'assistant', content, ...extra } }] };
}

function message(content: unknown, stop_reason = 'end_turn') {
  return { type: 'message', role: 'assistant', stop_reason, content };
}

const block = (text: string) => ({ type: 'text', text });

test('sends nothing and builds only the exact body for one unchanged user message', context => {
  const fetch = context.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request'); });
  const prompt = '  Synthetic <text> with 日本語\n';
  const common = { model: modelId, stream: false, messages: [{ role: 'user', content: prompt }] };
  assert.deepEqual(buildByokTextBody(profile(openai), prompt, 32),
    { ok: true, value: { ...common, max_completion_tokens: 32 } });
  assert.deepEqual(buildByokTextBody(profile(anthropic), prompt, 128),
    { ok: true, value: { ...common, max_tokens: 128 } });
  assert.equal(buildByokTextBody(profile(anthropic), 'x'.repeat(4096), 1).ok, true);
  assert.equal(buildByokTextBody(profile(openai), 'x', 512).ok, true);
  for (const invalid of ['', ' \t', 'x'.repeat(4097), [{ text: marker }], null]) {
    assert.deepEqual(buildByokTextBody(profile(openai), invalid, 32), { ok: false, code: 'invalid-text' });
  }
  for (const invalid of [undefined, '32', 1.5, 0, 513, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(buildByokTextBody(profile(anthropic), marker, invalid), { ok: false, code: 'invalid-output-limit' });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('only an explicit field choice changes Chat output caps and Messages rejects the Chat-only field', context => {
  const fetch = context.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request'); });
  const names = ['max_completion_tokens', 'max_tokens'] as const;
  const prompts = [{ role: 'user', content: marker }];
  for (const field of names) {
    for (const limit of [1, 512]) {
      assert.deepEqual(buildByokTextBody(profile(openai), marker, limit, field),
        { ok: true, value: { model: modelId, stream: false, messages: prompts, [field]: limit } });
    }
    for (const limit of [0, 513]) {
      assert.deepEqual(buildByokTextBody(profile(openai), marker, limit, field),
        { ok: false, code: 'invalid-output-limit' });
    }
  }
  assert.deepEqual(buildByokTextBody(profile(anthropic), marker, 32, 'max_tokens'),
    buildByokTextBody(profile(anthropic), marker, 32));
  for (const [protocol, field] of [
    [openai, null], [openai, ''], [openai, marker], [openai, ['max_tokens']],
    [openai, { max_tokens: 12, max_completion_tokens: 12 }], [anthropic, 'max_completion_tokens'],
  ] as const) {
    assert.deepEqual(buildByokTextBody(profile(protocol), marker, 32, field),
      { ok: false, code: 'invalid-output-field' });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('preserves literal text, including ordered Messages blocks, without accepting another protocol', () => {
  const text = ' <b>plain</b>\n日本語';
  assert.deepEqual(decodeByokTextReply(openai, chat(text, 'stop', { tool_calls: [], refusal: null })),
    { ok: true, value: text });
  assert.deepEqual(decodeByokTextReply(anthropic, message([block(' <b>plain</b>\n'), block('日本語')])),
    { ok: true, value: text });
  assert.deepEqual(decodeByokTextReply(openai, message([block(text)])), { ok: false, code: 'invalid-response' });
  assert.deepEqual(decodeByokTextReply(anthropic, chat(text)), { ok: false, code: 'invalid-response' });
});

test('never emits partial, refused or unsupported payload data', () => {
  const tool = { type: 'tool_use', input: { data: marker } };
  const openaiCases = [
    [chat(marker, 'content_filter'), 'refused'],
    [chat(marker, 'stop', { refusal: marker }), 'refused'],
    [chat(marker, 'length'), 'truncated'],
    [chat(marker, 'tool_calls'), 'unsupported-response'],
    [chat(marker, 'function_call'), 'unsupported-response'],
    [chat(marker, 'stop', { tool_calls: [tool] }), 'unsupported-response'],
    [chat(marker, 'stop', { function_call: tool }), 'unsupported-response'],
    [chat(marker, 'stop', { audio: { transcript: marker } }), 'unsupported-response'],
    [chat(marker, 'stop', { reasoning_content: marker }), 'unsupported-response'],
    [chat(marker, 'gateway-special-stop'), 'unsupported-response'],
    [{ object: 'chat.completion', choices: [...chat(marker).choices, ...chat(marker).choices] }, 'unsupported-response'],
  ] as const;
  for (const [payload, code] of openaiCases) assert.deepEqual(decodeByokTextReply(openai, payload), { ok: false, code });

  const messagesCases = [
    [message([block(marker)], 'refusal'), 'refused'],
    [message([block(marker)], 'max_tokens'), 'truncated'],
    [message([block(marker)], 'model_context_window_exceeded'), 'truncated'],
    [message([block(marker), tool], 'tool_use'), 'unsupported-response'],
    [message([block(marker)], 'pause_turn'), 'unsupported-response'],
    [message([block(marker)], 'stop_sequence'), 'unsupported-response'],
    [message([block(marker), tool]), 'unsupported-response'],
    [message([{ type: 'thinking', thinking: marker }, block(marker)]), 'unsupported-response'],
  ] as const;
  for (const [payload, code] of messagesCases) {
    assert.deepEqual(decodeByokTextReply(anthropic, payload), { ok: false, code });
  }
});

test('bounded result, block counts, and empty or malformed data have fixed failure codes', () => {
  const invalid = { ok: false, code: 'invalid-response' };
  assert.deepEqual(decodeByokTextReply(openai, { error: { message: marker } }), invalid);
  assert.deepEqual(decodeByokTextReply(openai, chat([block(marker)])), invalid);
  assert.deepEqual(decodeByokTextReply(openai, { object: 'chat.completion.chunk', choices: chat(marker).choices }), invalid);
  assert.deepEqual(decodeByokTextReply(anthropic, message([{ type: 'text', text: { payload: marker } }])), invalid);
  assert.deepEqual(decodeByokTextReply(anthropic, message('not a block list')), invalid);
  assert.deepEqual(decodeByokTextReply(openai, chat(null)), { ok: false, code: 'empty' });
  assert.deepEqual(decodeByokTextReply(anthropic, message([])), { ok: false, code: 'empty' });
  assert.deepEqual(decodeByokTextReply(anthropic, message([block(' '), block('\n')])), { ok: false, code: 'empty' });
  assert.equal(decodeByokTextReply(openai, chat('x'.repeat(8192))).ok, true);
  assert.deepEqual(decodeByokTextReply(openai, chat('x'.repeat(8193))), { ok: false, code: 'too-large' });
  assert.deepEqual(decodeByokTextReply(anthropic, message([block('x'.repeat(8192)), block(marker)])),
    { ok: false, code: 'too-large' });
  assert.deepEqual(decodeByokTextReply(anthropic, message(Array(17).fill(block(marker)))),
    { ok: false, code: 'too-large' });
});
