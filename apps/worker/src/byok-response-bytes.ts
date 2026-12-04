import { BYOK_RESPONSE_BYTE_LIMIT, decodeByokTextEnvelope, validateByokTextEnvelopeHead } from './byok-http-envelope.ts';

type Failure = 'aborted' | 'stream-error' | 'invalid-chunk' | 'too-large' | 'too-many-chunks';
type Result = { ok: true; bytes: Uint8Array } | { ok: false; code: Failure };

const maxChunks = 1024;
const abortMarker = Symbol();
const typedByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')?.get;

function chunkLength(value: Uint8Array): number | null {
  try {
    const size: unknown = typedByteLength?.call(value);
    return typeof size === 'number' && size > 0 ? size : null;
  } catch { return null; }
}

/**
 * Read an already-authorized, successful non-streaming JSON response body
 * under a caller-controlled deadline. Owns only this stream reader. Does
 * not validate status/MIME or bound allocations made by the stream producer.
 */
export async function collectByokResponseBytes(body: ReadableStream<unknown>, signal: AbortSignal): Promise<Result> {
  let reader: ReadableStreamDefaultReader<unknown>;
  try { reader = body.getReader(); }
  catch { return { ok: false, code: signal.aborted ? 'aborted' : 'stream-error' }; }

  let complete = false;
  let onAbort: (() => void) | undefined;
  try {
    if (signal.aborted) return { ok: false, code: 'aborted' };
    const aborted = new Promise<typeof abortMarker>(resolve => {
      onAbort = () => { resolve(abortMarker); };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const output = new Uint8Array(BYOK_RESPONSE_BYTE_LIMIT);
    let written = 0;
    let chunks = 0;
    for (;;) {
      if (signal.aborted) return { ok: false, code: 'aborted' };
      const read = await Promise.race([reader.read(), aborted]);
      if (read === abortMarker || signal.aborted) return { ok: false, code: 'aborted' };
      if (read.done) {
        complete = true;
        return { ok: true, bytes: output.slice(0, written) };
      }

      const chunk = read.value;
      if (!(chunk instanceof Uint8Array)) return { ok: false, code: 'invalid-chunk' };
      const size = chunkLength(chunk);
      if (size === null) return { ok: false, code: 'invalid-chunk' };
      if (size > output.length - written) return { ok: false, code: 'too-large' };
      if (chunks === maxChunks) return { ok: false, code: 'too-many-chunks' };
      // A fixed-size target also prevents a growing source view from
      // writing into any additional space in the destination buffer.
      try { output.subarray(written, written + size).set(chunk); }
      catch { return { ok: false, code: 'invalid-chunk' }; }
      if (chunkLength(chunk) !== size) return { ok: false, code: 'invalid-chunk' };
      written += size;
      chunks++;
    }
  } catch {
    return { ok: false, code: signal.aborted ? 'aborted' : 'stream-error' };
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    if (!complete) {
      // Cancellation can settle slowly or reject. The collector must
      // return at the deadline without forwarding that raw failure.
      try { void reader.cancel().catch(() => {}); }
      catch { /* Discard source errors. */ }
    }
    try { reader.releaseLock(); }
    catch { /* No stale reader or raw exception leaves this function. */ }
  }
}

type TextResult = ReturnType<typeof decodeByokTextEnvelope> | { ok: false; code: Failure };

/**
 * Offline response seam: the lazy factory supplies an in-memory stream only.
 * It does not send, connect, authorize, schedule retries, or own any socket.
 */
export async function readByokTextResponse(
  protocol: unknown, status: unknown, contentType: unknown, signal: AbortSignal,
  getBody: () => ReadableStream<unknown> | null,
): Promise<TextResult> {
  const head = validateByokTextEnvelopeHead(protocol, status, contentType);
  if (!head.ok) return head;
  if (signal.aborted) return { ok: false, code: 'aborted' };

  let body: ReadableStream<unknown> | null;
  try {
    body = getBody();
    if (!(body instanceof ReadableStream)) {
      return { ok: false, code: signal.aborted ? 'aborted' : 'stream-error' };
    }
  } catch { return { ok: false, code: signal.aborted ? 'aborted' : 'stream-error' }; }

  const collected = await collectByokResponseBytes(body, signal);
  if (!collected.ok) return collected;
  if (signal.aborted) return { ok: false, code: 'aborted' };
  return decodeByokTextEnvelope(head.protocol, status, contentType, collected.bytes);
}
