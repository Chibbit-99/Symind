import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseByokProfile } from '../apps/worker/src/byok-profile.ts';

const fixture = {
  protocol: 'openai-chat-completions',
  baseUrl: 'https://gateway.example/v1',
  modelId: 'vendor/Test-Model:synthetic',
};

test('derives only the chosen operation and preserves the explicit gateway prefix', () => {
  assert.deepEqual(parseByokProfile({ ...fixture, baseUrl: 'HTTPS://Gateway.Example:443/study/API/v1/' }), {
    ok: true,
    profile: {
      protocol: 'openai-chat-completions',
      baseUrl: 'https://gateway.example/study/API/v1',
      modelId: fixture.modelId,
      operationUrl: 'https://gateway.example/study/API/v1/chat/completions',
    },
  });
  assert.deepEqual(parseByokProfile({ ...fixture, protocol: 'anthropic-messages',
    baseUrl: 'https://compat.example:8443/custom-2/v1', modelId: 'test-family-2027-01-01' }), {
    ok: true,
    profile: {
      protocol: 'anthropic-messages',
      baseUrl: 'https://compat.example:8443/custom-2/v1',
      modelId: 'test-family-2027-01-01',
      operationUrl: 'https://compat.example:8443/custom-2/v1/messages',
    },
  });
  assert.deepEqual(parseByokProfile({ ...fixture, protocol: 'anthropic-messages', baseUrl: 'https://compat.example/' }), {
    ok: true,
    profile: { protocol: 'anthropic-messages', baseUrl: 'https://compat.example', modelId: fixture.modelId,
      operationUrl: 'https://compat.example/messages' },
  });
});

test('rejects local or structurally ambiguous endpoint syntax without returning the input', () => {
  for (const baseUrl of [
    'http://gateway.example/v1', '//gateway.example/v1', 'https:/gateway.example/v1',
    'https://gateway.example/v1?', 'https://gateway.example/v1#',
    'https://gateway.example/v1?key=synthetic-private-value', 'https://gateway.example/v1#synthetic-marker',
    'https://fake-user:synthetic-private-value@gateway.example/v1', 'https://@gateway.example/v1',
    'https://gateway.example/v1//', 'https://gateway.example/v1/../other', 'https://gateway.example/v1/./other',
    'https://gateway.example/v1/%2E%2e/other', 'https://gateway.example/v1%2Fother',
    'https://gateway.example/v1\\other', 'https://gateway.example/v1%5cother',
    'https://gateway.example/v1%252Fother', 'https://gateway.example/v1\n',
    'https://gateway.example:0/v1', 'https://gateway.example:65536/v1',
    'https://gateway.example./v1', 'https://127.0.0.1/v1', 'https://127.1/v1', 'https://0x7f.0.0.1/v1',
    'https://[::1]/v1', 'https://localhost/v1', 'https://gateway.localhost/v1', 'https://gateway.local/v1',
    'https://gateway.internal/v1', 'https://my.home.arpa/v1',
    'https://gateway.example/' + 'x'.repeat(1024),
  ]) {
    assert.deepEqual(parseByokProfile({ ...fixture, baseUrl }), { ok: false, code: 'invalid-base-url' });
  }
});

test('rejects unexpected fields, types, getters and unsupported protocol with fixed errors', () => {
  let getterExecuted = false;
  const accessor = { ...fixture, get baseUrl() { getterExecuted = true; return 'https://gateway.example'; } };
  const revoked = Proxy.revocable(fixture, {});
  revoked.revoke();
  for (const value of [
    revoked.proxy, null, [], 'synthetic-private-value', { ...fixture, syntheticSecret: 'not-a-key' },
    Object.create(fixture), { ...fixture, [Symbol('extra')]: false },
    { protocol: fixture.protocol, baseUrl: fixture.baseUrl },
  ]) {
    assert.deepEqual(parseByokProfile(value), { ok: false, code: 'invalid-profile' });
  }
  assert.deepEqual(parseByokProfile(accessor), { ok: false, code: 'invalid-base-url' });
  assert.equal(getterExecuted, false);
  for (const protocol of ['', undefined, ['anthropic-messages'], 'some-synthetic-protocol']) {
    assert.deepEqual(parseByokProfile({ ...fixture, protocol }), { ok: false, code: 'invalid-protocol' });
  }
});

test('does not default, trim, reinterpret or include a rejected model ID', () => {
  for (const modelId of ['', ' leading', 'trailing ', 'inner space', 'x\n', 'x\u0085', 'unicode\u200bformat',
    'x'.repeat(201), 123, { name: 'fake' }]) {
    assert.deepEqual(parseByokProfile({ ...fixture, modelId }), { ok: false, code: 'invalid-model-id' });
  }
  const longId = 'x'.repeat(200);
  const result = parseByokProfile({ ...fixture, modelId: longId });
  assert.ok(result.ok);
  assert.equal(result.profile.modelId, longId);
});
