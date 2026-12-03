import type { parseByokProfile } from './byok-profile.ts';

type Profile = Extract<ReturnType<typeof parseByokProfile>, { ok: true }>['profile'];
type Protocol = Profile['protocol'];
type Result<T, Code extends string> = { ok: true; value: T } | { ok: false; code: Code };
type CommonBody = {
  model: string;
  stream: false;
  messages: [{ role: 'user'; content: string }];
};
type TextRequest = CommonBody & ({ max_completion_tokens: number } | { max_tokens: number });
type RequestResult = Result<TextRequest, 'invalid-text' | 'invalid-output-limit'>;
type ReplyResult = Result<string,
  'invalid-response' | 'unsupported-response' | 'too-large' | 'empty' | 'refused' | 'truncated'>;

const MAX_INPUT = 4096;
const MAX_OUTPUT_TOKENS = 512;
const MAX_OUTPUT_TEXT = 8192;
const MAX_TEXT_BLOCKS = 16;

/**
 * Only the current, non-streamed, single-user-message body subset. No headers,
 * URL, credentials or legacy token-field fallback. This does not send anything.
 */
export function buildByokTextBody(profile: Profile, text: unknown, maxOutputTokens: unknown): RequestResult {
  if (typeof text !== 'string' || text.length > MAX_INPUT || !text.trim()) return { ok: false, code: 'invalid-text' };
  if (typeof maxOutputTokens !== 'number' || !Number.isInteger(maxOutputTokens) ||
      maxOutputTokens < 1 || maxOutputTokens > MAX_OUTPUT_TOKENS) {
    return { ok: false, code: 'invalid-output-limit' };
  }
  const base: CommonBody = {
    model: profile.modelId,
    stream: false,
    messages: [{ role: 'user', content: text }],
  };
  const value = profile.protocol === 'openai-chat-completions'
    ? { ...base, max_completion_tokens: maxOutputTokens }
    : { ...base, max_tokens: maxOutputTokens };
  return { ok: true, value };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function own(object: Record<string, unknown>, name: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, name);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

function present(value: unknown): boolean { return value !== null && value !== undefined; }

function plainText(value: unknown): ReplyResult {
  if (value === null || value === '') return { ok: false, code: 'empty' };
  if (typeof value !== 'string') return { ok: false, code: 'invalid-response' };
  if (value.length > MAX_OUTPUT_TEXT) return { ok: false, code: 'too-large' };
  if (!value.trim()) return { ok: false, code: 'empty' };
  return { ok: true, value };
}

function chatCompletionsText(payload: Record<string, unknown>): ReplyResult {
  if (own(payload, 'object') !== 'chat.completion') return { ok: false, code: 'invalid-response' };
  const choices: unknown = own(payload, 'choices');
  if (!Array.isArray(choices) || choices.length === 0) return { ok: false, code: 'invalid-response' };
  if (choices.length !== 1) return { ok: false, code: 'unsupported-response' };
  const choice: unknown = choices[0];
  if (!record(choice) || own(choice, 'index') !== 0) return { ok: false, code: 'invalid-response' };
  const message = own(choice, 'message');
  if (!record(message) || own(message, 'role') !== 'assistant') return { ok: false, code: 'invalid-response' };

  const stop = own(choice, 'finish_reason');
  const refusal = own(message, 'refusal');
  if (stop === 'content_filter' || typeof refusal === 'string') return { ok: false, code: 'refused' };
  if (present(refusal)) return { ok: false, code: 'invalid-response' };
  if (stop === 'length') return { ok: false, code: 'truncated' };
  if (typeof stop !== 'string') return { ok: false, code: 'invalid-response' };
  const tools = own(message, 'tool_calls');
  if (stop !== 'stop' || (present(tools) && !(Array.isArray(tools) && tools.length === 0)) ||
      present(own(message, 'function_call')) || present(own(message, 'audio')) ||
      present(own(message, 'reasoning_content')) || present(own(message, 'reasoning'))) {
    return { ok: false, code: 'unsupported-response' };
  }
  return plainText(own(message, 'content'));
}

function messagesText(payload: Record<string, unknown>): ReplyResult {
  if (own(payload, 'type') !== 'message' || own(payload, 'role') !== 'assistant') {
    return { ok: false, code: 'invalid-response' };
  }

  const stop = own(payload, 'stop_reason');
  if (stop === 'refusal') return { ok: false, code: 'refused' };
  if (stop === 'max_tokens' || stop === 'model_context_window_exceeded') return { ok: false, code: 'truncated' };
  if (typeof stop !== 'string') return { ok: false, code: 'invalid-response' };
  if (stop !== 'end_turn') return { ok: false, code: 'unsupported-response' };

  const blocks: unknown = own(payload, 'content');
  if (!Array.isArray(blocks)) return { ok: false, code: 'invalid-response' };
  if (blocks.length > MAX_TEXT_BLOCKS) return { ok: false, code: 'too-large' };
  let value = '';
  for (const block of blocks as unknown[]) {
    if (!record(block) || typeof own(block, 'type') !== 'string') return { ok: false, code: 'invalid-response' };
    if (own(block, 'type') !== 'text') return { ok: false, code: 'unsupported-response' };
    const text = own(block, 'text');
    if (typeof text !== 'string') return { ok: false, code: 'invalid-response' };
    if (value.length + text.length > MAX_OUTPUT_TEXT) return { ok: false, code: 'too-large' };
    value += text;
  }
  return plainText(value);
}

/**
 * Normalize only a complete plain-text reply from an already-decoded JSON body.
 * Does not bound transport bytes, authenticate a destination, handle HTTP
 * statuses, or make any response safe to render as HTML or run as instructions.
 */
export function decodeByokTextReply(protocol: Protocol, payload: unknown): ReplyResult {
  try {
    if (!record(payload)) return { ok: false, code: 'invalid-response' };
    if (protocol === 'openai-chat-completions') return chatCompletionsText(payload);
    if (protocol === 'anthropic-messages') return messagesText(payload);
    return { ok: false, code: 'invalid-response' };
  } catch { return { ok: false, code: 'invalid-response' }; }
}
