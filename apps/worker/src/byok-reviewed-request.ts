import { encodeByokTextRequest } from './byok-http-envelope.ts';
import { parseByokProfile } from './byok-profile.ts';
import { buildByokTextBody } from './byok-text-protocol.ts';

type Comparison =
  | { ok: true; code: 'same' }
  | { ok: false; code: 'invalid-time' | 'outside-review-window' | 'invalid-candidate' | 'changed' };
type ReviewedRequest =
  | { ok: true; compare: (candidate: unknown, now: unknown) => Comparison }
  | { ok: false; code: 'invalid-review' };

const maxReviewMs = 5 * 60 * 1000;
const disallowedRevisionCharacter = /[^a-zA-Z0-9_-]/;
const requiredFields = new Set(['profile', 'bindingRevision', 'text', 'maxOutputTokens']);

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function ownData(record: object, key: string): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  if (!property || !Object.hasOwn(property, 'value')) throw new Error('Invalid reviewed request fields.');
  return property.value as unknown;
}

function snapshot(candidate: unknown) {
  try {
    if (!candidate || typeof candidate !== 'object') return null;
    const prototype: unknown = Object.getPrototypeOf(candidate);
    const fields = Reflect.ownKeys(candidate);
    if ((prototype !== Object.prototype && prototype !== null) || fields.length < 4 || fields.length > 5 ||
        !fields.every(key => typeof key === 'string' && (requiredFields.has(key) || key === 'outputCapField'))) {
      return null;
    }
    const revision = ownData(candidate, 'bindingRevision');
    if (typeof revision !== 'string' || !revision || revision.length > 64 || disallowedRevisionCharacter.test(revision)) {
      return null;
    }
    const profile = parseByokProfile(ownData(candidate, 'profile'));
    if (!profile.ok) return null;
    const cap = fields.includes('outputCapField') ? ownData(candidate, 'outputCapField') : undefined;
    const packet = encodeByokTextRequest(buildByokTextBody(profile.profile, ownData(candidate, 'text'),
      ownData(candidate, 'maxOutputTokens'), cap));
    if (!packet.ok) return null;
    const { protocol, operationUrl, modelId } = profile.profile;
    return { revision, protocol, operationUrl, modelId, bytes: packet.bytes };
  } catch { return null; }
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (const [index, byte] of left.entries()) difference |= byte ^ (right[index] ?? 0);
  return difference === 0;
}

/**
 * Compare already-reviewed synthetic content at a caller-supplied time.
 * The closure retains only privately owned bytes and canonical metadata.
 * It does not create consent or authorize sending; it is reusable, not a
 * one-use grant, revocation check, storage format, or transport API.
 */
export function captureByokReviewedRequest(
  candidate: unknown, reviewedAt: unknown, expiresAt: unknown,
): ReviewedRequest {
  if (!isTime(reviewedAt) || !isTime(expiresAt) || expiresAt <= reviewedAt ||
      expiresAt - reviewedAt > maxReviewMs) return { ok: false, code: 'invalid-review' };
  const reviewed = snapshot(candidate);
  if (!reviewed) return { ok: false, code: 'invalid-review' };

  return { ok: true, compare(current, now) {
    if (!isTime(now)) return { ok: false, code: 'invalid-time' };
    if (now < reviewedAt || now >= expiresAt) return { ok: false, code: 'outside-review-window' };
    const present = snapshot(current);
    if (!present) return { ok: false, code: 'invalid-candidate' };
    return present.revision === reviewed.revision && present.protocol === reviewed.protocol &&
      present.operationUrl === reviewed.operationUrl && present.modelId === reviewed.modelId &&
      sameBytes(reviewed.bytes, present.bytes) ? { ok: true, code: 'same' } : { ok: false, code: 'changed' };
  } };
}
