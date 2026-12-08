const scope = 'Offline synthetic fixtures only; no credentials, requests, or provider availability checks.';
const prompt = 'fixture-prompt-not-reported';
const reply = 'fixture-reply-not-reported';
const model = 'fixture-model-not-reported';
const base = 'https://diagnostic.example:443/custom/v1/';
const mime = 'application/json; charset=utf-8';

const chat = (message, finish = 'stop') => ({
  object: 'chat.completion', choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', ...message } }],
});
const messages = (content, stop = 'end_turn') => ({ type: 'message', role: 'assistant', stop_reason: stop, content });

const scenarios = [
  {
    name: 'OpenAI Chat Completions', protocol: 'openai-chat-completions', operation: '/chat/completions',
    cap: 'max_completion_tokens', complete: chat({ content: reply }),
    unsupported: chat({ content: reply, tool_calls: [{ name: 'fixture-tool-not-reported' }] }, 'tool_calls'),
    truncated: chat({ content: reply }, 'length'),
  },
  {
    name: 'Anthropic Messages', protocol: 'anthropic-messages', operation: '/messages',
    cap: 'max_tokens', complete: messages([{ type: 'text', text: reply }]),
    unsupported: messages([{ type: 'tool_use', name: 'fixture-tool-not-reported' }], 'tool_use'),
    truncated: messages([{ type: 'text', text: reply }], 'max_tokens'),
  },
];

function requireFixture(condition) {
  if (!condition) throw new Error('Unexpected fixture outcome.');
}

async function check() {
  const { parseByokProfile } = await import('../apps/worker/src/byok-profile.ts');
  const { buildByokTextBody } = await import('../apps/worker/src/byok-text-protocol.ts');
  const { encodeByokTextRequest } = await import('../apps/worker/src/byok-http-envelope.ts');
  const { readByokTextResponse } = await import('../apps/worker/src/byok-response-bytes.ts');

  const lines = [scope];
  for (const sample of scenarios) {
    const report = (fixture, outcome) => lines.push(`${sample.name} | ${fixture}: ${outcome}`);
    const profile = input => parseByokProfile({ protocol: sample.protocol, baseUrl: input, modelId: model });
    const parsed = profile(base);
    requireFixture(parsed.ok && parsed.profile.operationUrl === `https://diagnostic.example/custom/v1${sample.operation}`);
    requireFixture(profile(base + '?fixture=not-reported').code === 'invalid-base-url');
    const request = encodeByokTextRequest(buildByokTextBody(parsed.profile, prompt, 16, sample.cap));
    requireFixture(request.ok);
    const body = JSON.parse(new TextDecoder().decode(request.bytes));
    requireFixture(Object.keys(body).sort().join() === [sample.cap, 'messages', 'model', 'stream'].sort().join() &&
      body.model === model && body.stream === false && body[sample.cap] === 16 &&
      body.messages.length === 1 && body.messages[0]?.role === 'user' && body.messages[0]?.content === prompt);
    report('custom URL and output cap', 'matched');

    const signal = new AbortController().signal;
    const read = (status, contentType, getBody) => readByokTextResponse(sample.protocol, status, contentType, signal, getBody);
    for (const [label, payload, expected] of [
      ['plain text', sample.complete, 'accepted'],
      ['tool response', sample.unsupported, 'unsupported-response'],
      ['output limit', sample.truncated, 'truncated'],
    ]) {
      const bytes = new TextEncoder().encode(JSON.stringify(payload));
      const result = await read(200, mime, () => new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 7));
          controller.enqueue(bytes.subarray(7));
          controller.close();
        },
      }));
      requireFixture(expected === 'accepted' ? result.ok && result.value === reply : !result.ok && result.code === expected);
      report(label, expected);
    }

    let bodyOpens = 0;
    const rejectBody = () => { bodyOpens++; throw new Error('fixture-body-not-reported'); };
    for (const [label, status, contentType, expected] of [
      ['non-JSON success', 200, 'text/event-stream', 'invalid-envelope'],
      ['redirect', 302, mime, 'rejected'],
      ['credential rejected', 401, mime, 'rejected'],
      ['rate limit', 429, mime, 'rate-limited'],
      ['temporary failure', 503, mime, 'unavailable'],
    ]) {
      const result = await read(status, contentType, rejectBody);
      requireFixture(!result.ok && result.code === expected && bodyOpens === 0);
      report(label, expected);
    }
  }
  lines.push('No live compatibility, free-tier eligibility, or safe credential transport verified.');
  return lines.join('\n');
}

if (process.argv.length > 2) {
  console.error('This offline check takes no arguments or credentials.');
  process.exitCode = 2;
} else {
  try { console.log(await check()); }
  catch {
    console.error('Offline synthetic BYOK check did not pass.');
    process.exitCode = 1;
  }
}
