import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureByokReviewedRequest } from '../apps/worker/src/byok-reviewed-request.ts';

const marker = 'SYNTHETIC_PRIVATE_MARKER_NOT_A_KEY';
const reviewedAt = 1000;
const expiresAt = 4000;
const gateway = 'https://reviewed.example/explicit/v1';
const operation = 'openai-chat-completions';

function fixture() {
  return {
    profile: { protocol: operation, baseUrl: gateway, modelId: 'vendor/Synthetic-Model' },
    bindingRevision: 'synthetic_revision-01',
    text: '  Synthetic café 日本語 🌱 ' + marker,
    maxOutputTokens: 25,
  };
}

function compareOf(input = fixture()) {
  const review = captureByokReviewedRequest(input, reviewedAt, expiresAt);
  assert(review.ok);
  assert.deepEqual(Object.keys(review).sort(), ['compare', 'ok']);
  assert(!JSON.stringify(review).includes(marker));
  return review.compare;
}

test('compares the exact emitted bytes and canonical operation without retaining caller aliases or sending', context => {
  const fetch = context.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network call.'); });
  const input = fixture();
  const compare = compareOf(input);
  input.text = 'Changed synthetic input';
  input.profile.baseUrl = 'https://changed.example/explicit/v1';
  input.bindingRevision = 'synthetic_revision-02';
  const canonical = { ...fixture(), profile: { ...fixture().profile, baseUrl: 'https://REVIEWED.example:443/explicit/v1/' },
    outputCapField: 'max_completion_tokens' };
  const same = { ok: true, code: 'same' };
  assert.deepEqual(compare(fixture(), reviewedAt), same);
  assert.deepEqual(compare(canonical, expiresAt - 1), same);
  // This is a comparison, not a replay or one-use check.
  assert.deepEqual(compare(canonical, expiresAt - 1), same);
  assert.deepEqual(compare(input, reviewedAt), { ok: false, code: 'changed' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('requires a fresh review when content, protocol, destination, model, caps or revision changes', () => {
  const input = fixture();
  const compare = compareOf(input);
  for (const changed of [
    { ...input, text: input.text + ' ' },
    { ...input, text: input.text.normalize('NFD') },
    { ...input, text: input.text.replace('café', 'caff') },
    { ...input, maxOutputTokens: 26 },
    { ...input, outputCapField: 'max_tokens' },
    { ...input, profile: { ...input.profile, baseUrl: 'https://reviewed.example:8443/explicit/v1' } },
    { ...input, profile: { ...input.profile, baseUrl: 'https://reviewed.example/other/v1' } },
    { ...input, profile: { ...input.profile, baseUrl: 'https://different.example/explicit/v1' } },
    { ...input, profile: { ...input.profile, protocol: 'anthropic-messages' } },
    { ...input, profile: { ...input.profile, modelId: 'vendor/synthetic-model' } },
    { ...input, bindingRevision: 'synthetic_revision-02' },
  ]) {
    const outcome = compare(changed, reviewedAt);
    assert.deepEqual(outcome, { ok: false, code: 'changed' });
    assert(!JSON.stringify(outcome).includes(marker));
  }
  const messages = { ...input, profile: { ...input.profile, protocol: 'anthropic-messages' } };
  const compareMessages = compareOf(messages);
  assert.deepEqual(compareMessages({ ...messages, outputCapField: 'max_tokens' }, reviewedAt), { ok: true, code: 'same' });
  assert.deepEqual(compareMessages({ ...messages, outputCapField: 'max_completion_tokens' }, reviewedAt),
    { ok: false, code: 'invalid-candidate' });
});

test('rejects unexpected fields, getters and invalid or oversized input without generic serialization', () => {
  const input = fixture();
  const compare = compareOf(input);
  let accessorsCalled = 0;
  const getters = [
    Object.defineProperty({ ...input }, 'text', { get() { accessorsCalled++; return marker; } }),
    Object.defineProperty({ ...input }, 'outputCapField', { get() { accessorsCalled++; return 'max_tokens'; } }),
    { ...input, profile: Object.defineProperty({ ...input.profile }, 'modelId', {
      get() { accessorsCalled++; return 'vendor/Synthetic-Model'; },
    }) },
  ];
  for (const invalid of [
    ...getters,
    { ...input, [Symbol('synthetic')]: marker },
    { ...input, unexpected: marker },
    { ...input, toJSON() { accessorsCalled++; throw new Error(marker); } },
    { ...input, profile: null },
    { ...input, bindingRevision: 'a'.repeat(65) },
    { ...input, bindingRevision: 'Whitespaces are invalid' },
    { ...input, bindingRevision: 'synthetic_revision\n' },
    { ...input, bindingRevision: '' },
    { ...input, text: ' ' },
    { ...input, text: '\u0000'.repeat(3000) },
    { ...input, maxOutputTokens: 513 },
    new Proxy({}, { ownKeys() { throw new Error(marker); } }),
  ]) {
    const creation = captureByokReviewedRequest(invalid, reviewedAt, expiresAt);
    const outcome = compare(invalid, reviewedAt);
    assert.deepEqual(creation, { ok: false, code: 'invalid-review' });
    assert.deepEqual(outcome, { ok: false, code: 'invalid-candidate' });
  }
  assert.equal(accessorsCalled, 0);
});

test('uses only explicit finite integer clocks, with an exclusive expiry', () => {
  const input = fixture();
  const compare = compareOf(input);
  for (const [start, stop] of [
    [reviewedAt, reviewedAt], [reviewedAt, reviewedAt - 1], [0, 300_001], [-1, expiresAt],
    [Number.NaN, expiresAt], [reviewedAt, Number.MAX_SAFE_INTEGER + 1], [reviewedAt, '4000'],
  ]) {
    assert.deepEqual(captureByokReviewedRequest(input, start, stop), { ok: false, code: 'invalid-review' });
  }
  assert.equal(captureByokReviewedRequest(input, 0, 300_000).ok, true);
  for (const invalid of [undefined, null, '4000', Infinity, -1, 1000.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(compare(input, invalid), { ok: false, code: 'invalid-time' });
  }
  let reads = 0;
  const inaccessible = new Proxy({}, { ownKeys() { reads++; return []; } });
  for (const outside of [reviewedAt - 1, expiresAt, expiresAt + 1]) {
    assert.deepEqual(compare(inaccessible, outside), { ok: false, code: 'outside-review-window' });
  }
  assert.equal(reads, 0);
});
