type ReviewPhase = 'ready' | 'reserved' | 'used' | 'revoked';
type ReviewState = Readonly<{
  phase: ReviewPhase;
  reviewId: string;
  operationId: string;
  expiresAt: number;
  lastAt: number;
}>;
type OperationEvent = Readonly<{ reviewId: string; operationId: string; at: number }>;
type ReviewEvent = OperationEvent & (
  { kind: 'reserve'; comparison: unknown } | { kind: 'finish' } | { kind: 'revoke' });
type TransitionFailure =
  'invalid-time' | 'stale-time' | 'different-operation' | 'terminal' |
  'expired' | 'out-of-order' | 'different-request';
type Transition = { ok: true; state: ReviewState } | { ok: false; code: TransitionFailure };

const maxWindowMs = 5 * 60 * 1000;
const invalidIdCharacter = /[^A-Za-z0-9_-]/;

function opaqueId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && !invalidIdCharacter.test(value);
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function sameComparison(input: unknown): boolean {
  if (!input || typeof input !== 'object') return false;
  try {
    const ok = Object.getOwnPropertyDescriptor(input, 'ok');
    const code = Object.getOwnPropertyDescriptor(input, 'code');
    return !!ok && Object.hasOwn(ok, 'value') && ok.value === true &&
      !!code && Object.hasOwn(code, 'value') && code.value === 'same';
  } catch { return false; }
}

/**
 * Offline state only: binds one synthetic review to one operation. The
 * caller must independently establish authenticity and current consent.
 */
export function createByokReviewLifecycle(
  reviewId: unknown, operationId: unknown, reviewedAt: unknown, expiresAt: unknown,
): ReviewState | null {
  if (!opaqueId(reviewId) || !opaqueId(operationId) || !isTime(reviewedAt) || !isTime(expiresAt) ||
      expiresAt <= reviewedAt || expiresAt - reviewedAt > maxWindowMs) return null;
  return Object.freeze({ phase: 'ready', reviewId, operationId, expiresAt, lastAt: reviewedAt });
}

/**
 * Pure reducer, not an authorization, send permit or concurrent replay guard.
 * Only the latest authoritative state can reject reuse; the caller must
 * atomically compare and replace it before any external effect. A matching
 * comparison here is only caller-supplied evidence, not authenticated consent.
 */
export function stepByokReviewLifecycle(state: ReviewState, event: ReviewEvent): Transition {
  if (event.reviewId !== state.reviewId || event.operationId !== state.operationId) {
    return { ok: false, code: 'different-operation' };
  }
  if (!isTime(event.at)) return { ok: false, code: 'invalid-time' };
  if (event.at < state.lastAt) return { ok: false, code: 'stale-time' };
  if (state.phase === 'used' || state.phase === 'revoked') return { ok: false, code: 'terminal' };

  const to = (phase: ReviewPhase): Transition => ({
    ok: true,
    state: Object.freeze({ phase, reviewId: state.reviewId, operationId: state.operationId,
      expiresAt: state.expiresAt, lastAt: event.at }),
  });
  if (event.kind === 'revoke') return to('revoked');
  if (event.at >= state.expiresAt) return { ok: false, code: 'expired' };
  if (event.kind === 'reserve' && state.phase === 'ready') {
    return sameComparison(event.comparison) ? to('reserved') : { ok: false, code: 'different-request' };
  }
  // Finish closes the attempted operation regardless of its outcome.
  if (event.kind === 'finish' && state.phase === 'reserved') return to('used');
  return { ok: false, code: 'out-of-order' };
}
