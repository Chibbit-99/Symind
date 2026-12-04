type Card = Readonly<{ prompt: string; answer: string; hint?: string }>;
type ReviewCounts = Readonly<{ total: number; got: number; needsPractice: number }>;
type Review = (ReviewCounts & { kind: 'card'; remaining: readonly Card[]; revealed: boolean;
  hintRevealed?: boolean; retryQueue?: readonly Card[] }) |
  (ReviewCounts & { kind: 'done'; retryQueue?: readonly Card[] }) |
  { kind: 'recall'; cards: readonly Card[]; index: number; keepMissed: boolean } |
  { kind: 'feedback-ready'; cards: readonly Card[]; keepMissed: boolean };
type ParseResult = { ok: true; cards: Card[] } |
  { ok: false; code: 'empty' | 'too-long' | 'too-many' } |
  { ok: false; code: 'bad-line'; line: number };

const MAX_TEXT = 5000;
const MAX_CARDS = 10;
const MAX_FIELD = 240;
const MAX_HINT_TEXT = MAX_CARDS * MAX_FIELD + (MAX_CARDS - 1) * 2;
type HintResult = { ok: true; cards: readonly Card[] } |
  { ok: false; code: 'too-long' | 'too-many' } |
  { ok: false; code: 'bad-line'; line: number };

function validReviewField(value: string, allowTabs = false): boolean {
  return value.length <= MAX_FIELD && !/\p{Cc}/u.test(allowTabs ? value.replace(/\t/g, '') : value);
}

type StructuredRow = { prompt: string; answer: string; hint: string };
type StructuredReview =
  { ok: true; cards: readonly Card[] } |
  { ok: false; code: 'wrong-count' } |
  { ok: false; code: 'bad-field'; row: number; field: keyof StructuredRow };

export function parseStructuredQuickReview(rows: readonly StructuredRow[]): StructuredReview {
  if (rows.length < 2 || rows.length > 3) return { ok: false, code: 'wrong-count' };
  const cards: Card[] = [];
  for (const [index, raw] of rows.entries()) {
    const prompt = raw.prompt.trim();
    const answer = raw.answer.trim();
    const hint = raw.hint.trim();
    if (index === 2 && !prompt && !answer && !hint) break;
    const row = index + 1;
    if (!prompt || !validReviewField(prompt, true)) return { ok: false, code: 'bad-field', row, field: 'prompt' };
    if (!answer || !validReviewField(answer, true)) return { ok: false, code: 'bad-field', row, field: 'answer' };
    if (!validReviewField(hint, true)) return { ok: false, code: 'bad-field', row, field: 'hint' };
    cards.push(hint ? { prompt, answer, hint } : { prompt, answer });
  }
  return { ok: true, cards };
}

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
    if (parts.length !== 2 || !prompt || !answer || !validReviewField(prompt) || !validReviewField(answer)) {
      return { ok: false, code: 'bad-line', line: index + 1 };
    }
    cards.push({ prompt, answer });
  }
  return cards.length === 0 ? { ok: false, code: 'empty' } : { ok: true, cards };
}

// Separate positional input: the existing prompt/answer grammar is unchanged.
export function addQuickReviewHints(cards: readonly Card[], text: string): HintResult {
  if (text.length > MAX_HINT_TEXT) return { ok: false, code: 'too-long' };
  const lines = text.split(/\r?\n/u);
  while (lines.at(-1)?.trim() === '') lines.pop();
  if (lines.length > cards.length || lines.length > MAX_CARDS) return { ok: false, code: 'too-many' };
  if (lines.length === 0) return { ok: true, cards };
  for (const [index, raw] of lines.entries()) {
    const hint = raw.trim();
    if (!validReviewField(hint)) return { ok: false, code: 'bad-line', line: index + 1 };
  }
  return {
    ok: true,
    cards: cards.map((card, index) => {
      const hint = lines[index]?.trim();
      return hint ? { ...card, hint } : card;
    }),
  };
}

export function beginQuickReview(cards: readonly Card[], keepMissed = false, recallFirst = false): Review | null {
  if (!cards.length || cards.length > MAX_CARDS) return null;
  if (recallFirst) return { kind: 'recall', cards, index: 0, keepMissed };
  return { kind: 'card', remaining: cards, total: cards.length, got: 0, needsPractice: 0, revealed: false,
    ...(keepMissed ? { retryQueue: [] } : {}) };
}

export function advanceQuickRecall(review: Review | null): Review | null {
  if (review?.kind !== 'recall') return review;
  const index = review.index + 1;
  return index < review.cards.length ? { ...review, index } :
    { kind: 'feedback-ready', cards: review.cards, keepMissed: review.keepMissed };
}

export function startQuickFeedback(review: Review | null): Review | null {
  return review?.kind === 'feedback-ready' ? beginQuickReview(review.cards, review.keepMissed) : review;
}

export function revealQuickReviewHint(review: Review | null): Review | null {
  return review?.kind === 'card' && !review.revealed && !review.hintRevealed && review.remaining[0]?.hint
    ? { ...review, hintRevealed: true } : review;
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
  if (review.kind === 'recall') {
    const card = review.cards[review.index];
    return card ? { kind: 'recall' as const, prompt: card.prompt, number: review.index + 1, total: review.cards.length } : null;
  }
  if (review.kind === 'feedback-ready') return { kind: 'feedback-ready' as const };
  if (review.kind === 'done') {
    const { total, got, needsPractice } = review;
    return { kind: 'done' as const, total, got, needsPractice, ...(review.retryQueue?.length ? { canRetry: true } : {}) };
  }
  const [card] = review.remaining;
  if (!card) return null;
  return {
    kind: 'card' as const, number: review.got + review.needsPractice + 1, total: review.total,
    prompt: card.prompt, ...(review.revealed ? { answer: card.answer } : {}),
    ...(!review.revealed && card.hint
      ? { hasHint: true, ...(review.hintRevealed ? { hint: card.hint } : {}) } : {}),
  };
}

export function wireQuickReview() {
  const panel = document.getElementById('quick-review');
  const form = panel?.querySelector<HTMLFormElement>('#quick-review-form');
  const input = form?.querySelector<HTMLTextAreaElement>('#quick-review-input');
  const hints = form?.querySelector<HTMLTextAreaElement>('#quick-review-hints');
  const modeButton = form?.querySelector<HTMLButtonElement>('#quick-review-editor-switch');
  const pastedEditor = form?.querySelector<HTMLElement>('#quick-review-pasted-editor');
  const structuredEditor = form?.querySelector<HTMLFieldSetElement>('#quick-review-structured-editor');
  const structuredInputs: Array<Record<keyof StructuredRow, HTMLInputElement>> = [];
  for (const row of structuredEditor?.querySelectorAll('[data-review-row]') ?? []) {
    const prompt = row.querySelector<HTMLInputElement>('input[data-prompt]');
    const answer = row.querySelector<HTMLInputElement>('input[data-answer]');
    const hint = row.querySelector<HTMLInputElement>('input[data-hint]');
    if (prompt && answer && hint) structuredInputs.push({ prompt, answer, hint });
  }
  const keepMissed = form?.querySelector<HTMLInputElement>('#quick-review-keep-missed');
  const recallFirst = form?.querySelector<HTMLInputElement>('#quick-review-recall-first');
  const status = panel?.querySelector<HTMLElement>('#quick-review-status');
  const card = panel?.querySelector<HTMLElement>('#quick-review-card');
  const prompt = card?.querySelector<HTMLElement>('#quick-review-prompt');
  const recallNext = card?.querySelector<HTMLButtonElement>('#quick-review-recall-next');
  const feedback = panel?.querySelector<HTMLButtonElement>('#quick-review-feedback');
  const hint = card?.querySelector<HTMLElement>('#quick-review-hint');
  const revealHint = card?.querySelector<HTMLButtonElement>('#quick-review-reveal-hint');
  const answer = card?.querySelector<HTMLElement>('#quick-review-answer');
  const reveal = card?.querySelector<HTMLButtonElement>('#quick-review-reveal');
  const scoring = card?.querySelector<HTMLElement>('#quick-review-scoring');
  const got = scoring?.querySelector<HTMLButtonElement>('#quick-review-got');
  const needsPractice = scoring?.querySelector<HTMLButtonElement>('#quick-review-needs');
  const clear = panel?.querySelector<HTMLButtonElement>('#quick-review-clear');
  const retry = panel?.querySelector<HTMLButtonElement>('#quick-review-retry');
  if (!panel || !form || !input || !hints || !modeButton || !pastedEditor || !structuredEditor ||
      structuredInputs.length !== 3 || !keepMissed || !recallFirst || !status || !card || !prompt ||
      !recallNext || !feedback || !hint || !revealHint || !answer || !reveal || !scoring || !got ||
      !needsPractice || !clear || !retry) return (_visible: boolean) => {};

  let review: Review | null = null;
  let useFields = false;
  const setEditor = (fields: boolean) => {
    useFields = fields;
    pastedEditor.hidden = fields;
    input.disabled = fields;
    hints.disabled = fields;
    structuredEditor.hidden = !fields;
    structuredEditor.disabled = !fields;
    modeButton.textContent = fields ? 'Use pasted pairs instead' : 'Use separate fields instead';
  };
  const clearEditor = () => {
    input.value = '';
    hints.value = '';
    for (const { prompt, answer, hint } of structuredInputs) {
      prompt.value = '';
      answer.value = '';
      hint.value = '';
    }
    keepMissed.checked = false;
    recallFirst.checked = false;
  };
  const draw = () => {
    const view = quickReviewView(review);
    form.hidden = view !== null;
    card.hidden = view?.kind !== 'card' && view?.kind !== 'recall';
    recallNext.hidden = view?.kind !== 'recall';
    recallNext.disabled = recallNext.hidden;
    recallNext.textContent = view?.kind === 'recall' && view.number === view.total ? 'Finish recall pass' : 'Next recall prompt';
    feedback.hidden = view?.kind !== 'feedback-ready';
    feedback.disabled = feedback.hidden;
    const visibleAnswer = view?.kind === 'card' ? view.answer : undefined;
    const visibleHint = view?.kind === 'card' ? view.hint : undefined;
    prompt.textContent = view?.kind === 'card' || view?.kind === 'recall' ? view.prompt : '';
    hint.textContent = visibleHint ?? '';
    hint.hidden = visibleHint === undefined;
    revealHint.hidden = view?.kind !== 'card' || !view.hasHint || visibleHint !== undefined;
    revealHint.disabled = revealHint.hidden;
    answer.textContent = visibleAnswer ?? '';
    answer.hidden = visibleAnswer === undefined;
    reveal.hidden = view?.kind !== 'card' || visibleAnswer !== undefined;
    reveal.disabled = reveal.hidden;
    scoring.hidden = visibleAnswer === undefined;
    got.disabled = visibleAnswer === undefined;
    needsPractice.disabled = visibleAnswer === undefined;
    if (view?.kind === 'card') status.textContent = 'Card ' + view.number + ' of ' + view.total + '.';
    else if (view?.kind === 'recall') status.textContent = `Recall prompt ${view.number} of ${view.total}.`;
    else if (view?.kind === 'feedback-ready') status.textContent = 'Recall pass complete. Start feedback when ready.';
    else if (view?.kind === 'done') {
      status.textContent = 'Review complete. Got it: ' + view.got + '. Needs practice: ' + view.needsPractice + '.';
    } else status.textContent = '';
    clear.textContent = view?.kind === 'done' ? 'Start over' : 'Clear review';
    retry.hidden = view?.kind !== 'done' || !view.canRetry;
    retry.disabled = retry.hidden;
  };
  const reset = () => {
    review = null;
    clearEditor();
    setEditor(false);
    draw();
  };
  modeButton.addEventListener('click', () => {
    if (panel.hidden || review !== null) return;
    clearEditor();
    setEditor(!useFields);
    status.textContent = '';
    (useFields ? structuredInputs[0]?.prompt : input)?.focus();
  });

  const start = (cards: readonly Card[]) => {
    review = beginQuickReview(cards, keepMissed.checked, recallFirst.checked);
    clearEditor();
    draw();
    prompt.focus();
  };

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (panel.hidden || review !== null) return;
    if (useFields) {
      const result = parseStructuredQuickReview(structuredInputs.map(({ prompt, answer, hint }) =>
        ({ prompt: prompt.value, answer: answer.value, hint: hint.value })));
      if (result.ok) start(result.cards);
      else if (result.code === 'bad-field') {
        status.textContent = 'Check the ' + result.field + ' for question ' + result.row +
          ': prompts and answers are required, and each field can contain up to 240 characters.';
        structuredInputs[result.row - 1]?.[result.field].focus();
      }
      return;
    }
    const parsed = parseQuickReview(input.value);
    if (!parsed.ok) {
      if (parsed.code === 'bad-line') {
        status.textContent = 'Check line ' + parsed.line + ': use one separator and up to 240 characters per side.';
      } else if (parsed.code === 'empty') status.textContent = 'Enter at least one prompt and answer.';
      else if (parsed.code === 'too-many') status.textContent = 'Use at most 10 pairs.';
      else status.textContent = 'Use no more than 5,000 characters.';
      return;
    }
    const withHints = addQuickReviewHints(parsed.cards, hints.value);
    if (!withHints.ok) {
      if (withHints.code === 'bad-line') {
        status.textContent = 'Check hint line ' + withHints.line + ': use up to 240 characters without control characters.';
      } else if (withHints.code === 'too-many') status.textContent = 'Use at most one hint line for each pair.';
      else status.textContent = 'Use at most 2,418 characters for hints.';
      hints.focus();
      return;
    }
    start(withHints.cards);
  });
  const clearInputError = () => { if (!panel.hidden && review === null) status.textContent = ''; };
  input.addEventListener('input', clearInputError);
  hints.addEventListener('input', clearInputError);
  structuredEditor.addEventListener('input', clearInputError);
  recallNext.addEventListener('click', () => {
    if (panel.hidden || recallNext.disabled) return;
    const next = advanceQuickRecall(review);
    if (next === review) return;
    review = next;
    draw();
    (review?.kind === 'feedback-ready' ? feedback : prompt).focus();
  });
  feedback.addEventListener('click', () => {
    if (panel.hidden || feedback.disabled) return;
    const next = startQuickFeedback(review);
    if (next === review) return;
    review = next;
    draw();
    prompt.focus();
  });
  revealHint.addEventListener('click', () => {
    if (panel.hidden || revealHint.disabled) return;
    const next = revealQuickReviewHint(review);
    if (next === review) return;
    review = next;
    draw();
    hint.focus();
  });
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
