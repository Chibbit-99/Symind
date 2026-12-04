import type { buildByokTextBody } from './byok-text-protocol.ts';
import { decodeByokTextReply } from './byok-text-protocol.ts';

type BuiltText = ReturnType<typeof buildByokTextBody>;
type Protocol = Parameters<typeof decodeByokTextReply>[0];
type Reply = ReturnType<typeof decodeByokTextReply>;
type PacketFailure = 'invalid-envelope' | 'rejected' | 'rate-limited' | 'unavailable' | 'too-large';
type PacketReply = Reply | { ok: false; code: PacketFailure };
type AcceptedHead = { ok: true; protocol: Protocol };
type EnvelopeHead = AcceptedHead | { ok: false; code: Exclude<PacketFailure, 'too-large'> };
type EncodedRequest = { ok: true; bytes: Uint8Array } |
  { ok: false; code: 'invalid-text' | 'invalid-output-limit' | 'invalid-request' | 'too-large' };

const requestLimit = 16 * 1024;
export const BYOK_RESPONSE_BYTE_LIMIT = 64 * 1024;
const encoder = new TextEncoder();
// An initial UTF-8 BOM stays visible to the JSON parser and fails closed.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const typedByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')?.get;
const jsonMime = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:"utf-8"|utf-8))?$/i;

function own(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object') return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

/**
 * Accept the result of the existing text builder, not a provider profile.
 * Copy only the allowed primitive body fields; this does not create a
 * Request, choose a destination, or add headers or credentials.
 */
export function encodeByokTextRequest(built: BuiltText): EncodedRequest {
  try {
    const ok = own(built, 'ok');
    if (ok === false) {
      const code = own(built, 'code');
      return code === 'invalid-text' || code === 'invalid-output-limit' ?
        { ok: false, code } : { ok: false, code: 'invalid-request' };
    }
    if (ok !== true) return { ok: false, code: 'invalid-request' };
    const value = own(built, 'value');
    const model = own(value, 'model');
    const messages = own(value, 'messages');
    const message = own(messages, '0');
    const text = own(message, 'content');
    const completionLimit = own(value, 'max_completion_tokens');
    const messagesLimit = own(value, 'max_tokens');
    const limit = completionLimit ?? messagesLimit;
    if (typeof model !== 'string' || !model || model.length > 200 || own(value, 'stream') !== false ||
        !Array.isArray(messages) || own(messages, 'length') !== 1 || own(message, 'role') !== 'user' ||
        typeof text !== 'string' || text.length > 4096 || !text.trim() ||
        typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 512 ||
        (completionLimit !== undefined && messagesLimit !== undefined)) {
      return { ok: false, code: 'invalid-request' };
    }
    const body = {
      model,
      stream: false,
      messages: [{ role: 'user', content: text }],
      ...(completionLimit !== undefined ? { max_completion_tokens: limit } : { max_tokens: limit }),
    };
    const bytes = encoder.encode(JSON.stringify(body));
    return bytes.length <= requestLimit ? { ok: true, bytes } : { ok: false, code: 'too-large' };
  } catch { return { ok: false, code: 'invalid-request' }; }
}

// Classify primitive head values without opening or inspecting any body.
export function validateByokTextEnvelopeHead(
  protocol: unknown, status: unknown, contentType: unknown,
): EnvelopeHead {
  if ((protocol !== 'openai-chat-completions' && protocol !== 'anthropic-messages') ||
    typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
    return { ok: false, code: 'invalid-envelope' };
  }
  if (status === 429) return { ok: false, code: 'rate-limited' };
  if (status >= 500) return { ok: false, code: 'unavailable' };
  if (status !== 200) return { ok: false, code: 'rejected' };
  if (typeof contentType !== 'string' || contentType.length > 128 || /[^ -~\t]/.test(contentType) ||
    !jsonMime.test(contentType.trim())) {
    return { ok: false, code: 'invalid-envelope' };
  }
  return { ok: true, protocol };
}

/**
 * Pure decoding of already-held response bytes. This is not a bounded
 * socket/stream reader or evidence that contacting a provider is safe.
 * In particular, non-success response bodies are never read or parsed.
 */
export function decodeByokTextEnvelope(
  protocol: Protocol, status: unknown, contentType: unknown, bodyBytes: unknown,
): PacketReply {
  const head = validateByokTextEnvelopeHead(protocol, status, contentType);
  if (!head.ok) return head;
  try {
    if (!(bodyBytes instanceof Uint8Array)) return { ok: false, code: 'invalid-envelope' };
    const length: unknown = typedByteLength?.call(bodyBytes);
    if (typeof length !== 'number') return { ok: false, code: 'invalid-envelope' };
    if (length > BYOK_RESPONSE_BYTE_LIMIT) return { ok: false, code: 'too-large' };
    // Use a fixed bounded copy, not overridable length or a resizable view.
    const bounded = new Uint8Array(length);
    bounded.set(bodyBytes);
    const json: unknown = JSON.parse(decoder.decode(bounded));
    return decodeByokTextReply(protocol, json);
  } catch { return { ok: false, code: 'invalid-envelope' }; }
}
