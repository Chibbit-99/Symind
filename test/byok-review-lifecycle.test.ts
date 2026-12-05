import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createByokReviewLifecycle, stepByokReviewLifecycle } from '../apps/worker/src/byok-review-lifecycle.ts';
import { captureByokReviewedRequest } from '../apps/worker/src/byok-reviewed-request.ts';

const review = { reviewId: 'synthetic_review-01', operationId: 'synthetic_attempt-01' };
const start = 1000;
const end = 5000;
const synthetic = {
  profile: {
    protocol: 'openai-chat-completions',
    baseUrl: 'https://lifecycle.example/account/pure-fixture/v1',
    modelId: 'vendor/Synthetic-Model',
  },
  bindingRevision: 'synthetic-binding-version',
  text: 'Synthetic practice prompt.',
  maxOutputTokens: 32,
};

function ready() {
  const state = createByokReviewLifecycle(review.reviewId, review.operationId, start, end);
  assert(state);
  return state;
}

function reviewedRequest() {
  const captured = captureByokReviewedRequest(synthetic, start, end);
  assert(captured.ok);
  return captured;
}

test('only one matching operation advances on the latest state, in order', context => {
  const fetch = context.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request.'); });
  const state = ready();
  const captured = reviewedRequest();
  const reserve = { ...review, kind: 'reserve', at: start, comparison: captured.compare(synthetic, start) } as const;
  const finish = { ...review, kind: 'finish', at: start + 10 } as const;
  assert.deepEqual(stepByokReviewLifecycle(state, finish), { ok: false, code: 'out-of-order' });
  const enriched = Object.defineProperty({ ...state }, 'syntheticPrivate', {
    enumerable: true,
    get() { assert.fail('The reducer must copy only its named state fields.'); },
  });
  const reserved = stepByokReviewLifecycle(enriched, reserve);
  assert(reserved.ok);
  assert.equal(reserved.state.phase, 'reserved');
  assert(!Object.hasOwn(reserved.state, 'syntheticPrivate'));
  assert.equal(state.phase, 'ready');
  assert(Object.isFrozen(reserved.state));
  assert.deepEqual(stepByokReviewLifecycle(reserved.state, reserve), { ok: false, code: 'out-of-order' });

  const used = stepByokReviewLifecycle(reserved.state, finish);
  assert(used.ok);
  assert.equal(used.state.phase, 'used');
  assert.deepEqual(stepByokReviewLifecycle(used.state, finish), { ok: false, code: 'terminal' });
  assert.deepEqual(stepByokReviewLifecycle(used.state, { ...reserve, at: finish.at }),
    { ok: false, code: 'terminal' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('refuses other IDs, mismatched reviewed bytes and malformed comparison evidence', () => {
  const state = ready();
  const captured = reviewedRequest();
  const at = start + 1;
  const compare = { ...review, kind: 'reserve', at, comparison: captured.compare(synthetic, at) } as const;
  for (const other of [
    { ...compare, operationId: 'synthetic_attempt-02' },
    { ...compare, reviewId: 'synthetic_review-02' },
    { ...compare, operationId: 'synthetic_attempt-01\n' },
  ]) assert.deepEqual(stepByokReviewLifecycle(state, other), { ok: false, code: 'different-operation' });
  let getters = 0;
  const unsafe = Object.defineProperty({ code: 'same' }, 'ok', { get() { getters++; return true; } });
  for (const comparison of [
    captured.compare({ ...synthetic, text: synthetic.text + ' ' }, at),
    captured.compare({ ...synthetic, bindingRevision: 'changed-fixture' }, at),
    { ok: true, code: 'other' }, { ok: false, code: 'same' }, null, unsafe,
  ]) assert.deepEqual(stepByokReviewLifecycle(state, { ...compare, comparison }), { ok: false, code: 'different-request' });
  assert.equal(getters, 0);
  assert.equal(state.phase, 'ready');
});

test('rejects backdated and expired operations and makes exact revocation permanent', () => {
  const state = ready();
  const captured = reviewedRequest();
  const at = start + 20;
  const reserve = { ...review, kind: 'reserve', at, comparison: captured.compare(synthetic, at) } as const;
  for (const [time, code] of [[-1, 'invalid-time'], [Infinity, 'invalid-time'], [start - 1, 'stale-time'],
    [end, 'expired'], [end + 1, 'expired']] as const) {
    assert.deepEqual(stepByokReviewLifecycle(state, { ...reserve, at: time }), { ok: false, code });
  }
  const reserved = stepByokReviewLifecycle(state, reserve);
  assert(reserved.ok);
  const finish = { ...review, kind: 'finish', at: at + 1 } as const;
  assert.deepEqual(stepByokReviewLifecycle(reserved.state, { ...finish, at: at - 1 }),
    { ok: false, code: 'stale-time' });
  assert.deepEqual(stepByokReviewLifecycle(reserved.state, { ...finish, at: end }),
    { ok: false, code: 'expired' });
  for (const base of [state, reserved.state]) {
    const event = { ...review, kind: 'revoke', at: at + 1 } as const;
    const revoked = stepByokReviewLifecycle(base, event);
    assert(revoked.ok);
    assert.equal(revoked.state.phase, 'revoked');
    assert.deepEqual(stepByokReviewLifecycle(revoked.state, finish), { ok: false, code: 'terminal' });
    assert.deepEqual(stepByokReviewLifecycle(revoked.state, event), { ok: false, code: 'terminal' });
  }
  const afterExpiry = stepByokReviewLifecycle(reserved.state, { ...review, kind: 'revoke', at: end });
  assert(afterExpiry.ok && afterExpiry.state.phase === 'revoked');
  for (const id of ['', 'not ASCII 🌱', 'trailing\n', 'x'.repeat(65), 123]) {
    assert.equal(createByokReviewLifecycle(id, review.operationId, start, end), null);
    assert.equal(createByokReviewLifecycle(review.reviewId, id, start, end), null);
  }
  for (const [from, to] of [[start, start], [start, start - 1], [0, 300_001], [-1, end], [0, Infinity], ['0', end]]) {
    assert.equal(createByokReviewLifecycle(review.reviewId, review.operationId, from, to), null);
  }
});

test('independent reads of the same older state are not an atomic replay barrier', () => {
  const state = ready();
  const event = { ...review, kind: 'reserve', at: start, comparison: reviewedRequest().compare(synthetic, start) } as const;
  const first = stepByokReviewLifecycle(state, event);
  const second = stepByokReviewLifecycle(state, event);
  assert(first.ok && second.ok, 'Independent callers can both propose an update from the prior state.');
  assert.deepEqual(first.state, second.state);
  assert.deepEqual(stepByokReviewLifecycle(first.state, event), { ok: false, code: 'out-of-order' });
});
