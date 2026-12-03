type Card = Readonly<{ prompt: string; answer: string }>;
type ReviewCounts = Readonly<{ total: number; got: number; needsPractice: number }>;
type Review = (ReviewCounts & { kind: 'card'; remaining: readonly Card[]; revealed: boolean; retryQueue?: readonly Card[] }) |
  (ReviewCounts & { kind: 'done'; retryQueue?: readonly Card[] });
type ParseResult = { ok: true; cards: Card[] } |
  { ok: false; code: 'empty' | 'too-long' | 'too-many' } |
  { ok: false; code: 'bad-line'; line: number };

const MAX_TEXT = 5000;
const MAX_CARDS = 10;
const MAX_FIELD = 240;

export function parseQuickReview(text: string): ParseResult {
  if (text.length > MAX_TEXT) return { ok: false, code: 'too-long' };
  const cards: Card[] = [];
  for (const [index, raw] of text.split(/\r?\n/u).entries()) {
    if (!raw.trim()) continue;
    if (cards.length === MAX_CARDS) return { ok: false, code: 'too-many' };
    const tabSeparated = raw.includes('\t');
    if (tabSeparated && raw.includes(' | ')) return { ok: false, code: 'bad-line', line: index + 1 };
    const parts = raw.split(tabSeparated ? '\t' : ' | ');
    const [left, right] = parts;
    const prompt = left?.trim();
    const answer = right?.trim();
    if (parts.length !== 2 || !prompt || !answer || prompt.length > MAX_FIELD || answer.length > MAX_FIELD ||
        /\p{Cc}/u.test(prompt) || /\p{Cc}/u.test(answer)) {
      return { ok: false, code: 'bad-line', line: index + 1 };
    }
    cards.push({ prompt, answer });
  }
  return cards.length === 0 ? { ok: false, code: 'empty' } : { ok: true, cards };
}

export function beginQuickReview(cards: readonly Card[], keepMissed = false): Review | null {
  if (!cards.length || cards.length > MAX_CARDS) return null;
  return { kind: 'card', remaining: cards, total: cards.length, got: 0, needsPractice: 0, revealed: false,
    ...(keepMissed ? { retryQueue: [] } : {}) };
}

export function revealQuickReview(review: Review | null): Review | null {
  return review?.kind === 'card' && !review.revealed ? { ...review, revealed: true } : review;
}

export function scoreQuickReview(review: Review | null, choice: 'got' | 'needs-practice'): Review | null {
  if (review?.kind !== 'card' || !review.revealed) return review;
  const { total, remaining } = review;
  const [card] = remaining;
  if (!card) return review;
  const got = review.got + (choice === 'got' ? 1 : 0);
  const needsPractice = review.needsPractice + (choice === 'needs-practice' ? 1 : 0);
  const retryQueue = review.retryQueue && (choice === 'needs-practice' ? [...review.retryQueue, card] : review.retryQueue);
  // Only opted-in misses survive scoring; a retry round never retains them.
  return remaining.length === 1 ? { kind: 'done', total, got, needsPractice, ...(retryQueue?.length ? { retryQueue } : {}) } :
    { kind: 'card', total, got, needsPractice, remaining: remaining.slice(1), revealed: false,
      ...(retryQueue ? { retryQueue } : {}) };
}

export function retryQuickReview(review: Review | null): Review | null {
  if (review?.kind !== 'done' || !review.retryQueue?.length) return review;
  return beginQuickReview(review.retryQueue);
}

export function quickReviewView(review: Review | null) {
  if (!review) return null;
  if (review.kind === 'done') {
    const { total, got, needsPractice } = review;
    return { kind: 'done' as const, total, got, needsPractice, ...(review.retryQueue?.length ? { canRetry: true } : {}) };
  }
  const [card] = review.remaining;
  if (!card) return null;
  return {
    kind: 'card' as const, number: review.got + review.needsPractice + 1, total: review.total,
    prompt: card.prompt, ...(review.revealed ? { answer: card.answer } : {}),
  };
}

export function wireQuickReview() {
  const panel = document.getElementById('quick-review');
  const form = panel?.querySelector<HTMLFormElement>('#quick-review-form');
  const input = form?.querySelector<HTMLTextAreaElement>('#quick-review-input');
  const keepMissed = form?.querySelector<HTMLInputElement>('#quick-review-keep-missed');
  const status = panel?.querySelector<HTMLElement>('#quick-review-status');
  const card = panel?.querySelector<HTMLElement>('#quick-review-card');
  const prompt = card?.querySelector<HTMLElement>('#quick-review-prompt');
  const answer = card?.querySelector<HTMLElement>('#quick-review-answer');
  const reveal = card?.querySelector<HTMLButtonElement>('#quick-review-reveal');
  const scoring = card?.querySelector<HTMLElement>('#quick-review-scoring');
  const got = scoring?.querySelector<HTMLButtonElement>('#quick-review-got');
  const needsPractice = scoring?.querySelector<HTMLButtonElement>('#quick-review-needs');
  const clear = panel?.querySelector<HTMLButtonElement>('#quick-review-clear');
  const retry = panel?.querySelector<HTMLButtonElement>('#quick-review-retry');
  if (!panel || !form || !input || !keepMissed || !status || !card || !prompt || !answer || !reveal ||
      !scoring || !got || !needsPractice || !clear || !retry) return (_visible: boolean) => {};

  let review: Review | null = null;
  const draw = () => {
    const view = quickReviewView(review);
    form.hidden = view !== null;
    card.hidden = view?.kind !== 'card';
    const visibleAnswer = view?.kind === 'card' ? view.answer : undefined;
    prompt.textContent = view?.kind === 'card' ? view.prompt : '';
    answer.textContent = visibleAnswer ?? '';
    answer.hidden = visibleAnswer === undefined;
    reveal.hidden = visibleAnswer !== undefined;
    reveal.disabled = card.hidden || visibleAnswer !== undefined;
    scoring.hidden = visibleAnswer === undefined;
    got.disabled = visibleAnswer === undefined;
    needsPractice.disabled = visibleAnswer === undefined;
    if (view?.kind === 'card') status.textContent = 'Card ' + view.number + ' of ' + view.total + '.';
    else if (view?.kind === 'done') {
      status.textContent = 'Review complete. Got it: ' + view.got + '. Needs practice: ' + view.needsPractice + '.';
    } else status.textContent = '';
    clear.textContent = view?.kind === 'done' ? 'Start over' : 'Clear review';
    retry.hidden = view?.kind !== 'done' || !view.canRetry;
    retry.disabled = retry.hidden;
  };
  const reset = () => {
    review = null;
    input.value = '';
    keepMissed.checked = false;
    draw();
  };

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (panel.hidden || review !== null) return;
    const parsed = parseQuickReview(input.value);
    if (!parsed.ok) {
      if (parsed.code === 'bad-line') {
        status.textContent = 'Check line ' + parsed.line + ': use one separator and up to 240 characters per side.';
      } else if (parsed.code === 'empty') status.textContent = 'Enter at least one prompt and answer.';
      else if (parsed.code === 'too-many') status.textContent = 'Use at most 10 pairs.';
      else status.textContent = 'Use no more than 5,000 characters.';
      return;
    }
    review = beginQuickReview(parsed.cards, keepMissed.checked);
    input.value = '';
    keepMissed.checked = false;
    draw();
    prompt.focus();
  });
  input.addEventListener('input', () => { if (!panel.hidden && review === null) status.textContent = ''; });
  reveal.addEventListener('click', () => {
    if (panel.hidden) return;
    const next = revealQuickReview(review);
    if (next === review) return;
    review = next;
    draw();
    answer.focus();
  });
  const score = (choice: 'got' | 'needs-practice') => {
    if (panel.hidden) return;
    const next = scoreQuickReview(review, choice);
    if (next === review) return;
    review = next;
    draw();
    if (review?.kind === 'done') status.focus();
    else prompt.focus();
  };
  got.addEventListener('click', () => score('got'));
  needsPractice.addEventListener('click', () => score('needs-practice'));
  retry.addEventListener('click', () => {
    if (panel.hidden || retry.disabled) return;
    const next = retryQuickReview(review);
    if (next === review) return;
    review = next;
    draw();
    prompt.focus();
  });
  clear.addEventListener('click', () => {
    if (panel.hidden) return;
    reset();
    input.focus();
  });
  window.addEventListener('pagehide', reset);

  return (visible: boolean) => {
    if (visible === !panel.hidden) return;
    reset();
    panel.hidden = !visible;
  };
}
