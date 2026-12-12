type Card = Readonly<{ prompt: string; answer: string; hint?: string }>;
type ReviewCounts = Readonly<{ total: number; got: number; needsPractice: number }>;
type QueuedCard = Readonly<{ card: Card; position: number; deferred?: true }>;
type HintGuide = { hintFirst?: true };
type RecallCards = HintGuide & { cards: readonly Card[]; keepMissed: boolean; positions?: readonly number[] };
type Review = (ReviewCounts & HintGuide & { kind: 'card'; remaining: readonly QueuedCard[]; revealed: boolean;
  hintRevealed?: boolean; retryQueue?: readonly QueuedCard[] }) |
  (ReviewCounts & HintGuide & { kind: 'done'; retryQueue?: readonly QueuedCard[] }) |
  (RecallCards & { kind: 'recall'; index: number }) |
  (RecallCards & { kind: 'feedback-ready' });
type ParseResult = { ok: true; cards: Card[] } |
  { ok: false; code: 'empty' | 'too-long' | 'too-many' } |
  { ok: false; code: 'bad-line'; line: number };

const MAX_TEXT = 5000;
const MAX_CARDS = 10;
const MAX_REVIEW_FILE_BYTES = 32 * 1024;
// A UTF-8 encoding uses at most three bytes per UTF-16 code unit.
const MAX_TEXT_FILE_BYTES = MAX_TEXT * 3;
const MAX_FIELD = 240;
const MAX_HINT_TEXT = MAX_CARDS * MAX_FIELD + (MAX_CARDS - 1) * 2;
type HintResult = { ok: true; cards: readonly Card[] } |
  { ok: false; code: 'too-long' | 'too-many' } |
  { ok: false; code: 'bad-line'; line: number };

function validReviewField(value: string, allowTabs = false): boolean {
  return value.length <= MAX_FIELD && !/\p{Cc}/u.test(allowTabs ? value.replace(/\t/g, '') : value);
}

const reviewFileKind = 'symind-quick-review';
const plainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function encodeQuickReviewFile(cards: readonly Card[]): string {
  return JSON.stringify({ kind: reviewFileKind, version: 1, cards: cards.map(({ prompt, answer, hint }) =>
    hint === undefined ? { prompt, answer } : { prompt, answer, hint }) }) + '\n';
}

export function encodeQuickReviewQuestions(cards: readonly Card[]): string | null {
  if (!cards.length || cards.length > MAX_CARDS ||
      cards.some(({ prompt }) => !prompt.trim() || !validReviewField(prompt))) return null;
  return cards.map(({ prompt }, index) => `${index + 1}. ${prompt}`).join('\n') + '\n';
}

export function parseQuickReviewFile(bytes: Uint8Array): readonly Card[] | null {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_REVIEW_FILE_BYTES) return null;
  try {
    const file: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
    if (!plainRecord(file) || Object.keys(file).length !== 3 ||
      !Object.hasOwn(file, 'kind') || !Object.hasOwn(file, 'version') || !Object.hasOwn(file, 'cards') ||
      file.kind !== reviewFileKind || file.version !== 1 || !Array.isArray(file.cards) ||
      file.cards.length === 0 || file.cards.length > MAX_CARDS) return null;
    const cards: Card[] = [];
    for (const row of file.cards as unknown[]) {
      if (!plainRecord(row) || Object.keys(row).some(key => key !== 'prompt' && key !== 'answer' && key !== 'hint') ||
        !Object.hasOwn(row, 'prompt') || !Object.hasOwn(row, 'answer') ||
        typeof row.prompt !== 'string' || typeof row.answer !== 'string' ||
        !row.prompt.trim() || !row.answer.trim() || !validReviewField(row.prompt, true) ||
        !validReviewField(row.answer, true)) return null;
      if (Object.hasOwn(row, 'hint')) {
        if (typeof row.hint !== 'string' || !row.hint.trim() || !validReviewField(row.hint, true)) return null;
        cards.push({ prompt: row.prompt, answer: row.answer, hint: row.hint });
      } else cards.push({ prompt: row.prompt, answer: row.answer });
    }
    return cards;
  } catch { return null; }
}

// Both files have already passed the existing per-file parser. Keep exact positions,
// including duplicate prompts, and never create a larger queue than one file can hold.
export function combineQuickReviewFiles(first: readonly Card[], second: readonly Card[]): readonly Card[] | null {
  return first.length && second.length && first.length + second.length <= MAX_CARDS ? [...first, ...second] : null;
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

// Keep the literal text of imported cards, including spaces, tabs and pipes.
export function validateEditedQuickReview(rows: readonly StructuredRow[]): StructuredReview {
  if (!rows.length || rows.length > MAX_CARDS) return { ok: false, code: 'wrong-count' };
  const cards: Card[] = [];
  for (const [index, { prompt, answer, hint }] of rows.entries()) {
    const row = index + 1;
    if (!prompt.trim() || !validReviewField(prompt, true)) return { ok: false, code: 'bad-field', row, field: 'prompt' };
    if (!answer.trim() || !validReviewField(answer, true)) return { ok: false, code: 'bad-field', row, field: 'answer' };
    if (hint && (!hint.trim() || !validReviewField(hint, true))) return { ok: false, code: 'bad-field', row, field: 'hint' };
    cards.push(hint ? { prompt, answer, hint } : { prompt, answer });
  }
  return { ok: true, cards };
}

// Textarea selection uses UTF-16 offsets, including blank physical lines.
export function quickReviewLineRange(text: string, line: number): { start: number; end: number } | null {
  if (text.length > MAX_TEXT || !Number.isInteger(line) || line < 1 || line > text.length + 1) return null;
  let start = 0;
  for (let current = 1; current < line; current++) {
    const newline = text.indexOf('\n', start);
    if (newline < 0) return null;
    start = newline + 1;
  }
  const newline = text.indexOf('\n', start);
  const end = newline < 0 ? text.length : newline;
  return { start, end: end > start && newline >= 0 && text[end - 1] === '\r' ? end - 1 : end };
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

export function parseQuickReviewTextFile(bytes: Uint8Array): readonly Card[] | null {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_TEXT_FILE_BYTES) return null;
  try {
    const parsed = parseQuickReview(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return parsed.ok ? parsed.cards : null;
  } catch { return null; }
}

// A deliberately bounded spreadsheet subset: one physical line per card,
// double-quoted cells for literal commas, and doubled quotes inside them.
function quickReviewCsvRow(line: string): string[] | null {
  const fields: string[] = [];
  let index = 0;
  while (fields.length < 3) {
    let value = '';
    if (line[index] === '"') {
      index++;
      for (;;) {
        const quote = line.indexOf('"', index);
        if (quote === -1) return null;
        value += line.slice(index, quote);
        index = quote + 1;
        if (line[index] !== '"') break;
        value += '"';
        index++;
      }
    } else {
      const comma = line.indexOf(',', index);
      const end = comma < 0 ? line.length : comma;
      value = line.slice(index, end);
      if (value.includes('"')) return null;
      index = end;
    }
    fields.push(value);
    if (index === line.length) return fields;
    if (line[index++] !== ',') return null;
  }
  return null;
}

export function parseQuickReviewCsvFile(bytes: Uint8Array): readonly Card[] | null {
  if (!bytes.byteLength || bytes.byteLength > MAX_REVIEW_FILE_BYTES) return null;
  try {
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split(/\r?\n/u);
    if (lines.at(-1) === '') lines.pop();
    const header = quickReviewCsvRow(lines[0] ?? '');
    if (!header || header[0] !== 'prompt' || header[1] !== 'answer' ||
        (header.length === 3 && header[2] !== 'hint') || lines.length < 2 || lines.length > MAX_CARDS + 1) return null;
    const rows: StructuredRow[] = [];
    for (const line of lines.slice(1)) {
      const fields = quickReviewCsvRow(line);
      if (!fields || fields.length !== header.length) return null;
      const [prompt, answer, hint = ''] = fields;
      if (prompt === undefined || answer === undefined) return null;
      rows.push({ prompt, answer, hint });
    }
    const parsed = validateEditedQuickReview(rows);
    return parsed.ok ? parsed.cards : null;
  } catch { return null; }
}

function reviewFileParser(name: string) {
  if (/\.csv$/i.test(name)) return {
    parse: parseQuickReviewCsvFile, maxBytes: MAX_REVIEW_FILE_BYTES,
    error: 'Choose a UTF-8 CSV with prompt,answer or prompt,answer,hint headers and 1–10 cards, up to 32 KiB.',
  };
  if (/\.(?:txt|tsv)$/i.test(name)) return {
    parse: parseQuickReviewTextFile, maxBytes: MAX_TEXT_FILE_BYTES,
    error: 'Choose a valid UTF-8 review text file: up to 5000 characters, 1–10 pairs, 240 characters per field.',
  };
  return {
    parse: parseQuickReviewFile, maxBytes: MAX_REVIEW_FILE_BYTES,
    error: 'Choose a valid Symind review JSON file: up to 32 KiB, 1–10 cards, 240 characters per field.',
  };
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

const hintGuide = (enabled?: boolean): HintGuide => enabled ? { hintFirst: true } : {};

function reviewCards(cards: readonly Card[], keepMissed: boolean, positions?: readonly number[], hintFirst?: boolean): Review {
  return { kind: 'card', remaining: cards.map((card, index) => ({ card, position: positions?.[index] ?? index })),
    total: cards.length, got: 0, needsPractice: 0, revealed: false, ...hintGuide(hintFirst),
    ...(keepMissed ? { retryQueue: [] } : {}) };
}

function shuffleCards(cards: readonly Card[], random: () => number): QueuedCard[] {
  const ordered = cards.map((card, position) => ({ card, position }));
  for (let end = ordered.length - 1; end > 0; end--) {
    const index = Math.floor(random() * (end + 1));
    const first = ordered[index], last = ordered[end];
    if (first && last) [ordered[end], ordered[index]] = [first, last];
  }
  return ordered;
}

export function beginQuickReview(
  cards: readonly Card[], keepMissed = false, recallFirst = false, direction: 'as-written' | 'swapped' = 'as-written',
  random?: () => number, hintFirst = false,
): Review | null {
  if (!cards.length || cards.length > MAX_CARDS) return null;
  // Original hints can disclose the new answer. The local file and authored pairs are never changed.
  const oriented = direction === 'swapped' ? cards.map(({ prompt, answer }) => ({ prompt: answer, answer: prompt })) : cards;
  const shuffled = random && cards.length > 1 ? shuffleCards(oriented, random) : undefined;
  const positions = shuffled?.map(entry => entry.position);
  const round = shuffled?.map(entry => entry.card) ?? oriented;
  const guided = hintFirst && direction === 'as-written';
  if (recallFirst) return { kind: 'recall', cards: round, index: 0, keepMissed,
    ...hintGuide(guided), ...(positions ? { positions } : {}) };
  return reviewCards(round, keepMissed, positions, guided);
}

export function advanceQuickRecall(review: Review | null): Review | null {
  if (review?.kind !== 'recall') return review;
  const index = review.index + 1;
  if (index < review.cards.length) return { ...review, index };
  const { cards, keepMissed, positions, hintFirst } = review;
  return { kind: 'feedback-ready', cards, keepMissed, ...hintGuide(hintFirst), ...(positions ? { positions } : {}) };
}

function canRevisitRecall(review: Review | null): review is Extract<Review, { kind: 'recall' }> {
  return review?.kind === 'recall' && review.index > 0;
}

export function previousQuickRecall(review: Review | null): Review | null {
  return canRevisitRecall(review) ? { ...review, index: review.index - 1 } : review;
}

export function revisitLastQuickRecall(review: Review | null): Review | null {
  if (review?.kind !== 'feedback-ready') return review;
  return { ...review, kind: 'recall', index: review.cards.length - 1 };
}

export function startQuickFeedback(review: Review | null): Review | null {
  return review?.kind === 'feedback-ready' ? reviewCards(review.cards, review.keepMissed, review.positions, review.hintFirst) : review;
}

export function revealQuickReviewHint(review: Review | null): Review | null {
  return review?.kind === 'card' && !review.revealed && !review.hintRevealed && review.remaining[0]?.card.hint
    ? { ...review, hintRevealed: true } : review;
}

const requiresHint = (review: Extract<Review, { kind: 'card' }>) =>
  Boolean(review.hintFirst && !review.hintRevealed && review.remaining[0]?.card.hint);

export function revealQuickReview(review: Review | null): Review | null {
  return review?.kind === 'card' && !review.revealed && !requiresHint(review) ? { ...review, revealed: true } : review;
}

function canDeferQuickReview(review: Review | null): review is Extract<Review, { kind: 'card' }> {
  return review?.kind === 'card' && !review.revealed && !review.hintRevealed &&
    review.remaining.length > 1 && !review.remaining[0]?.deferred;
}

export function deferQuickReview(review: Review | null): Review | null {
  if (!canDeferQuickReview(review)) return review;
  const [current, ...rest] = review.remaining;
  return current ? { ...review, remaining: [...rest, { ...current, deferred: true }] } : review;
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
  return remaining.length === 1 ?
    { kind: 'done', total, got, needsPractice, ...(retryQueue?.length ? { retryQueue, ...hintGuide(review.hintFirst) } : {}) } :
    { kind: 'card', total, got, needsPractice, remaining: remaining.slice(1), revealed: false,
      ...hintGuide(review.hintFirst), ...(retryQueue ? { retryQueue } : {}) };
}

// One exact before/after pair, never a history or part of the graded review state.
export function createQuickRatingUndo() {
  let receipt: { before: Review; after: Review } | null = null;
  return {
    record(review: Review | null, choice: 'got' | 'needs-practice', enabled: boolean) {
      const scored = scoreQuickReview(review, choice);
      if (review && scored && scored !== review) receipt = enabled ? { before: review, after: scored } : null;
      return scored;
    },
    appliesTo(review: Review | null) {
      return Boolean(receipt && receipt.after === review);
    },
    undo(review: Review | null) {
      if (!receipt || receipt.after !== review) return review;
      const { before } = receipt;
      receipt = null;
      return before;
    },
    discard() { receipt = null; },
  };
}

export function missedQuickReviewEntries(review: Review | null): readonly QueuedCard[] {
  if (review?.kind !== 'done' || !review.retryQueue?.length || review.retryQueue.length > MAX_CARDS) return [];
  return review.retryQueue.toSorted((a, b) => a.position - b.position);
}

function missedQuickReviewCards(review: Review | null): Card[] | null {
  const missed = missedQuickReviewEntries(review);
  return missed.length ? missed.map(({ card }) => card) : null;
}

export function retryQuickReview(review: Review | null): Review | null {
  const cards = missedQuickReviewCards(review);
  return cards && review?.kind === 'done' ? reviewCards(cards, false, undefined, review.hintFirst) : review;
}

export function retryOnlyMissedQuickReview(review: Review | null, selected: QueuedCard): Review | null {
  if (review?.kind !== 'done' || !missedQuickReviewEntries(review).includes(selected)) return review;
  return reviewCards([selected.card], false, [selected.position], review.hintFirst);
}

export function encodeMissedQuickReviewFile(review: Review | null): string | null {
  const cards = missedQuickReviewCards(review);
  return cards ? encodeQuickReviewFile(cards) : null;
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
  const card = review.remaining[0]?.card;
  if (!card) return null;
  return {
    kind: 'card' as const, number: review.got + review.needsPractice + 1, total: review.total,
    prompt: card.prompt, ...(review.revealed ? { answer: card.answer } : {}),
    ...(!review.revealed && requiresHint(review) ? { requiresHint: true } : {}),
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
  const ratingUndo = form?.querySelector<HTMLInputElement>('#quick-review-rating-undo');
  const recallFirst = form?.querySelector<HTMLInputElement>('#quick-review-recall-first');
  const hintFirst = form?.querySelector<HTMLInputElement>('#quick-review-hint-first');
  const swap = form?.querySelector<HTMLInputElement>('#quick-review-swap');
  const shuffle = form?.querySelector<HTMLInputElement>('#quick-review-shuffle');
  const status = panel?.querySelector<HTMLElement>('#quick-review-status');
  const card = panel?.querySelector<HTMLElement>('#quick-review-card');
  const prompt = card?.querySelector<HTMLElement>('#quick-review-prompt');
  const recallNext = card?.querySelector<HTMLButtonElement>('#quick-review-recall-next');
  const feedback = panel?.querySelector<HTMLButtonElement>('#quick-review-feedback');
  const hint = card?.querySelector<HTMLElement>('#quick-review-hint');
  const revealHint = card?.querySelector<HTMLButtonElement>('#quick-review-reveal-hint');
  const answer = card?.querySelector<HTMLElement>('#quick-review-answer');
  const reveal = card?.querySelector<HTMLButtonElement>('#quick-review-reveal');
  const defer = card?.querySelector<HTMLButtonElement>('#quick-review-defer');
  const scoring = card?.querySelector<HTMLElement>('#quick-review-scoring');
  const got = scoring?.querySelector<HTMLButtonElement>('#quick-review-got');
  const needsPractice = scoring?.querySelector<HTMLButtonElement>('#quick-review-needs');
  const clear = panel?.querySelector<HTMLButtonElement>('#quick-review-clear');
  const retry = panel?.querySelector<HTMLButtonElement>('#quick-review-retry');
  const missedFile = panel?.querySelector<HTMLElement>('#quick-review-missed-file');
  const prepareMissed = missedFile?.querySelector<HTMLButtonElement>('#quick-review-missed-prepare');
  const downloadMissed = missedFile?.querySelector<HTMLAnchorElement>('#quick-review-missed-download');
  const missedStatus = missedFile?.querySelector<HTMLElement>('#quick-review-missed-status');
  const files = panel?.querySelector<HTMLDetailsElement>('#quick-review-files');
  const prepareFile = files?.querySelector<HTMLButtonElement>('#quick-review-file-prepare');
  const download = files?.querySelector<HTMLAnchorElement>('#quick-review-file-download');
  const fileInput = files?.querySelector<HTMLInputElement>('#quick-review-file-input');
  const firstFileLabel = files?.querySelector<HTMLLabelElement>('label[for="quick-review-file-input"]');
  const startFile = files?.querySelector<HTMLButtonElement>('#quick-review-file-start');
  const twoFiles = files?.querySelector<HTMLElement>('#quick-review-two-files');
  const chooseSecond = twoFiles?.querySelector<HTMLButtonElement>('#quick-review-second-choose');
  const secondInput = twoFiles?.querySelector<HTMLInputElement>('#quick-review-second-input');
  const twoStatus = twoFiles?.querySelector<HTMLElement>('#quick-review-two-files-status');
  const startTwo = twoFiles?.querySelector<HTMLButtonElement>('#quick-review-two-files-start');
  const clearSecond = twoFiles?.querySelector<HTMLButtonElement>('#quick-review-second-clear');
  const range = files?.querySelector<HTMLFieldSetElement>('#quick-review-file-range');
  const rangeControls = range?.querySelector<HTMLElement>('#quick-review-file-range-controls');
  const rangeStatus = range?.querySelector<HTMLElement>('#quick-review-file-range-status');
  const cancelFile = files?.querySelector<HTMLButtonElement>('#quick-review-file-cancel');
  const fileStatus = files?.querySelector<HTMLElement>('#quick-review-file-status');
  const editFile = files?.querySelector<HTMLButtonElement>('#quick-review-file-edit');
  const editSelected = files?.querySelector<HTMLButtonElement>('#quick-review-file-edit-selected');
  const selectedCopyWarning = files?.querySelector<HTMLElement>('#quick-review-selected-copy-warning');
  const copyEditor = files?.querySelector<HTMLElement>('#quick-review-copy-editor');
  const copyFields = copyEditor?.querySelector<HTMLElement>('#quick-review-copy-fields');
  const practiceCopy = copyEditor?.querySelector<HTMLButtonElement>('#quick-review-copy-practice');
  const prepareCopy = copyEditor?.querySelector<HTMLButtonElement>('#quick-review-copy-prepare');
  const discardCopy = copyEditor?.querySelector<HTMLButtonElement>('#quick-review-copy-discard');
  const copyDownload = copyEditor?.querySelector<HTMLAnchorElement>('#quick-review-copy-download');
  if (!panel || !form || !input || !hints || !modeButton || !pastedEditor || !structuredEditor ||
      structuredInputs.length !== 3 || !keepMissed || !ratingUndo || !recallFirst || !hintFirst || !swap || !shuffle || !status || !card || !prompt ||
      !recallNext || !feedback || !hint || !revealHint || !answer || !reveal || !defer || !scoring || !got ||
      !needsPractice || !clear || !retry || !missedFile || !prepareMissed || !downloadMissed || !missedStatus ||
      !files || !prepareFile || !download || !fileInput || !firstFileLabel || !startFile || !range || !rangeControls || !rangeStatus ||
      !cancelFile || !fileStatus || !editFile || !editSelected || !selectedCopyWarning || !copyEditor || !copyFields ||
      !practiceCopy || !prepareCopy || !discardCopy || !copyDownload || !twoFiles || !chooseSecond || !secondInput ||
      !twoStatus || !startTwo || !clearSecond) return (_visible: boolean) => {};

  const recallPrevious = document.createElement('button');
  recallPrevious.type = 'button';
  recallPrevious.textContent = 'Previous recall prompt';
  recallPrevious.hidden = true;
  recallPrevious.disabled = true;
  recallNext.after(' ', recallPrevious);

  const revisitLast = document.createElement('button');
  revisitLast.type = 'button';
  revisitLast.textContent = 'Revisit last recall prompt';
  revisitLast.hidden = true;
  revisitLast.disabled = true;
  feedback.after(' ', revisitLast);

  // No name or form membership: this answer is a scratch field, not card data or a submission.
  const scratch = document.createElement('details');
  scratch.className = 'desk-next-about';
  scratch.hidden = true;
  const scratchToggle = document.createElement('summary');
  scratchToggle.textContent = 'Type a private answer';
  const scratchLabel = document.createElement('label');
  const scratchInput = document.createElement('textarea');
  scratchInput.id = 'quick-review-scratch-input';
  scratchLabel.htmlFor = scratchInput.id;
  scratchLabel.textContent = 'Your answer (optional)';
  scratchInput.rows = 2;
  scratchInput.maxLength = MAX_FIELD;
  scratchInput.autocomplete = 'off';
  scratchInput.spellcheck = false;
  scratchInput.setAttribute('autocapitalize', 'off');
  scratchInput.setAttribute('autocorrect', 'off');
  scratchInput.style.display = 'block';
  scratchInput.style.inlineSize = '100%';
  scratchInput.style.font = 'inherit';
  const scratchHelp = document.createElement('p');
  scratchHelp.id = 'quick-review-scratch-help';
  scratchHelp.textContent = 'Not saved or scored. Clears when you leave the card or switch away.';
  scratchInput.setAttribute('aria-describedby', scratchHelp.id);
  const scratchReveal = document.createElement('button');
  scratchReveal.type = 'button';
  scratchReveal.textContent = 'Reveal answer to compare';
  scratch.append(scratchToggle, scratchLabel, scratchInput, scratchHelp, scratchReveal);
  defer.after(scratch);
  const comparison = document.createElement('p');
  comparison.id = 'quick-review-scratch-comparison';
  comparison.style.overflowWrap = 'anywhere';
  comparison.style.whiteSpace = 'pre-wrap';
  comparison.hidden = true;
  answer.after(comparison);
  const clearScratch = () => {
    scratch.open = false;
    scratchInput.value = '';
    comparison.textContent = '';
    comparison.hidden = true;
    answer.removeAttribute('aria-describedby');
  };
  scratchToggle.addEventListener('click', event => {
    if (!event.isTrusted || scratch.closest('[hidden], [inert]') || document.hidden) {
      event.preventDefault();
    } else {
      retireRatingUndo();
      if (scratch.open) scratchInput.value = '';
    }
  });
  window.addEventListener('hashchange', clearScratch);
  let scratchCard: QueuedCard | undefined;
  const ratings = createQuickRatingUndo();
  let allowRatingUndo = false;
  let undoButton: HTMLButtonElement | undefined;
  const undoNotice = ' Undo last rating is available.';
  const retireRatingUndo = () => {
    ratings.discard();
    undoButton?.remove();
    undoButton = undefined;
    const message = status.textContent ?? '';
    if (message.endsWith(undoNotice)) status.textContent = message.slice(0, -undoNotice.length);
  };
  window.addEventListener('hashchange', retireRatingUndo);
  scratchInput.addEventListener('input', retireRatingUndo);

  const questionPreview = document.createElement('details');
  questionPreview.id = 'quick-review-question-preview';
  questionPreview.hidden = true;
  const questionSummary = document.createElement('summary');
  questionSummary.textContent = 'Preview selected questions';
  const questionList = document.createElement('ol');
  questionList.setAttribute('aria-label', 'Selected questions in file order');
  const questionHelp = document.createElement('p');
  questionHelp.textContent = 'Uncheck any card you want to skip in this review.';
  const prepareQuestions = document.createElement('button');
  prepareQuestions.type = 'button';
  prepareQuestions.textContent = 'Prepare questions-only text';
  prepareQuestions.disabled = true;
  const downloadQuestions = document.createElement('a');
  downloadQuestions.className = 'desk-quiet-link';
  downloadQuestions.textContent = 'Download questions-only text';
  downloadQuestions.download = 'symind-review-questions.txt';
  downloadQuestions.hidden = true;
  const sheetStatus = document.createElement('p');
  sheetStatus.setAttribute('role', 'status');
  const sheetControls = document.createElement('div');
  sheetControls.className = 'draft-controls';
  sheetControls.append(prepareQuestions, downloadQuestions);
  questionPreview.append(questionSummary, questionHelp, questionList, sheetControls, sheetStatus);
  // Preserve the established last-card → Start file review keyboard order.
  startFile.after(questionPreview);

  let review: Review | null = null;
  const inspectMissed = document.createElement('button');
  inspectMissed.type = 'button';
  inspectMissed.textContent = 'Inspect missed cards';
  inspectMissed.hidden = true;
  const inspection = document.createElement('section');
  inspection.id = 'quick-review-missed-inspection';
  inspection.setAttribute('aria-label', 'Missed cards from this review');
  inspection.hidden = true;
  const inspectionHelp = document.createElement('p');
  inspectionHelp.id = 'quick-review-missed-inspection-help';
  const inspectionRows = document.createElement('ol');
  inspection.append(inspectionHelp, inspectionRows);
  inspectMissed.setAttribute('aria-controls', inspection.id);
  inspectMissed.setAttribute('aria-expanded', 'false');
  missedFile.after(inspectMissed, inspection);
  let inspectedReview: Review | null = null;
  let openedAnswer: { button: HTMLButtonElement; output: HTMLElement; number: number } | null = null;
  const closeMissedAnswer = () => {
    if (!openedAnswer) return;
    openedAnswer.button.setAttribute('aria-expanded', 'false');
    openedAnswer.button.textContent = `Show answer for missed card ${openedAnswer.number}`;
    openedAnswer.output.textContent = '';
    openedAnswer.output.hidden = true;
    openedAnswer = null;
  };
  const closeMissedInspection = () => {
    closeMissedAnswer();
    inspectedReview = null;
    inspectionHelp.textContent = '';
    inspectionRows.replaceChildren();
    inspection.hidden = true;
    inspectMissed.setAttribute('aria-expanded', 'false');
  };
  const canInspect = (control: HTMLElement) =>
    !panel.hidden && !inspectMissed.hidden && !document.hidden && panel.contains(control) &&
    !control.closest('[hidden], [inert]');
  inspectMissed.addEventListener('click', event => {
    if (!event.isTrusted || !canInspect(inspectMissed)) return;
    if (inspectedReview === review) { closeMissedInspection(); return; }
    const completed = review;
    const missed = missedQuickReviewEntries(completed);
    if (!completed || !missed.length) return;
    inspectedReview = completed;
    inspectionHelp.textContent = 'Retrying one card replaces these results and discards the other retained misses. ' +
      'To keep them, choose Prepare missed cards file, then Download missed cards JSON before retrying.';
    inspectionRows.replaceChildren(...missed.map(entry => {
      const { card: { prompt, answer }, position } = entry;
      const row = document.createElement('li');
      row.value = position + 1;
      const question = document.createElement('p');
      question.textContent = prompt;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = `Show answer for missed card ${position + 1}`;
      button.setAttribute('aria-expanded', 'false');
      const output = document.createElement('p');
      output.id = `quick-review-missed-answer-${position + 1}`;
      output.hidden = true;
      button.setAttribute('aria-controls', output.id);
      button.addEventListener('click', activation => {
        if (!activation.isTrusted || inspectedReview !== completed || review !== completed ||
            !canInspect(button) || !inspectionRows.contains(button)) return;
        const same = openedAnswer?.button === button;
        closeMissedAnswer();
        if (same) return;
        output.textContent = answer;
        output.hidden = false;
        button.setAttribute('aria-expanded', 'true');
        button.textContent = `Hide answer for missed card ${position + 1}`;
        openedAnswer = { button, output, number: position + 1 };
      });
      const retryCard = document.createElement('button');
      retryCard.type = 'button';
      retryCard.textContent = `Retry only card ${position + 1}`;
      retryCard.setAttribute('aria-describedby', inspectionHelp.id);
      retryCard.addEventListener('click', activation => {
        if (!activation.isTrusted || inspectedReview !== completed || review !== completed ||
            !canInspect(retryCard) || !inspectionRows.contains(retryCard)) return;
        takeRetry(retryOnlyMissedQuickReview(review, entry));
      });
      row.append(question, button, output, ' ', retryCard);
      return row;
    }));
    inspection.hidden = false;
    inspectMissed.setAttribute('aria-expanded', 'true');
  });
  window.addEventListener('hashchange', closeMissedInspection);
  document.addEventListener('visibilitychange', () => { if (document.hidden) closeMissedInspection(); });
  let useFields = false;
  let fileEpoch = 0;
  let loading = false;
  type LocalReview = { file: File; cards: readonly Card[] };
  let imported: LocalReview | null = null;
  let second: LocalReview | null = null;
  let secondEpoch = 0;
  let secondLoading = false;
  const pairing = () => secondLoading || second !== null;
  let rangeInputs: { first: HTMLSelectElement; last: HTMLSelectElement } | null = null;
  const skippedFileCards = new Set<number>();
  let downloadUrl: string | null = null;
  let preparedJson: string | null = null;
  let missedUrl: string | null = null;
  let preparedMissed: Review | null = null;
  const clearMissedDownload = () => {
    if (missedUrl) URL.revokeObjectURL(missedUrl);
    missedUrl = null;
    preparedMissed = null;
    downloadMissed.removeAttribute('href');
    downloadMissed.hidden = true;
    missedStatus.textContent = '';
  };
  const copyInputs: Array<Record<keyof StructuredRow, HTMLTextAreaElement>> = [];
  const editingCopy = () => copyInputs.length > 0;
  const editorClean = () => !input.value && !hints.value &&
    structuredInputs.every(row => !row.prompt.value && !row.answer.value && !row.hint.value);
  const fileToolsAvailable = () => !panel.hidden && files.open && !files.hidden && review === null &&
    document.visibilityState === 'visible';
  const selectedFileRange = () => {
    if (!imported || fileInput.files?.[0] !== imported.file) return null;
    const { cards } = imported;
    if (cards.length === 1) return { first: 0, cards };
    const selection = rangeInputs;
    if (!selection || !rangeControls.contains(selection.first) || !rangeControls.contains(selection.last)) return null;
    const first = selection.first.selectedIndex;
    const last = selection.last.selectedIndex;
    if (first < 0 || last < first || last >= cards.length ||
        selection.first.value !== String(first + 1) || selection.last.value !== String(last + 1)) return null;
    return { first, cards: cards.slice(first, last + 1) };
  };
  const selectedFileCards = (selection = selectedFileRange()) =>
    selection ? selection.cards.filter((_, index) => !skippedFileCards.has(selection.first + index)) : null;
  const reflectFileSelection = (selected: readonly Card[] | null) => {
    startFile.disabled = startFile.hidden || review !== null || !selected?.length;
    const count = imported?.cards.length ?? 0;
    const canEditSubset = fileToolsAvailable() && !startFile.disabled && selected !== null && selected.length < count;
    editSelected.disabled = editSelected.hidden = selectedCopyWarning.hidden = !canEditSubset;
    const message = range.hidden ? '' : selected === null ? 'First card must be on or before last card.' :
      selected.length ? `${selected.length} of ${count} cards selected.` : 'No cards selected. Keep at least one card to start.';
    if (rangeStatus.textContent !== message) rangeStatus.textContent = message;
  };
  type QuestionSheet = { source: LocalReview; picks: { card: Card; position: number }[] };
  let preparedQuestions: (QuestionSheet & { url: string }) | null = null;
  const clearQuestionSheet = () => {
    if (preparedQuestions) URL.revokeObjectURL(preparedQuestions.url);
    preparedQuestions = null;
    downloadQuestions.removeAttribute('href');
    downloadQuestions.hidden = true;
    sheetStatus.textContent = '';
  };
  const questionSheetSelection = (): QuestionSheet | null => {
    const source = imported;
    if (!source || !rangeInputs || !fileToolsAvailable() || pairing() || swap.checked ||
        !editorClean() || editingCopy() || !files.contains(questionPreview) || !questionPreview.open ||
        questionPreview.closest('[hidden], [inert]')) return null;
    const range = selectedFileRange();
    if (!range) return null;
    const picks = range.cards.flatMap((card, index) => {
      const position = range.first + index;
      return skippedFileCards.has(position) ? [] : [{ card, position }];
    });
    return picks.length ? { source, picks } : null;
  };
  const clearQuestionPreview = () => {
    clearQuestionSheet();
    prepareQuestions.disabled = true;
    questionPreview.hidden = true;
    questionPreview.open = false;
    questionList.replaceChildren();
  };
  const drawQuestionPreview = (selection = selectedFileRange()) => {
    const source = imported;
    const epoch = fileEpoch;
    // In swapped mode the original questions would be the answers.
    if (!rangeInputs || !selection || !source || pairing() || swap.checked || !fileToolsAvailable()) {
      clearQuestionPreview();
      return;
    }
    questionPreview.hidden = false;
    clearQuestionSheet();
    prepareQuestions.disabled = !questionSheetSelection();
    if (!questionPreview.open) { questionList.replaceChildren(); return; }
    questionList.start = selection.first + 1;
    questionList.replaceChildren(...selection.cards.map((card, index) => {
      const row = document.createElement('li');
      const label = document.createElement('label');
      const keep = document.createElement('input');
      const position = selection.first + index;
      keep.type = 'checkbox';
      keep.checked = !skippedFileCards.has(position);
      keep.setAttribute('aria-label', `Keep card ${position + 1}: ${card.prompt}`);
      keep.addEventListener('click', event => {
        const current = selectedFileRange();
        if (!event.isTrusted || fileEpoch !== epoch || imported !== source || !current ||
            !fileToolsAvailable() || pairing() || questionPreview.hidden || !questionPreview.open || swap.checked ||
            !questionList.contains(keep) || current.cards[position - current.first] !== card) {
          event.preventDefault();
          return;
        }
        if (keep.checked) skippedFileCards.delete(position);
        else skippedFileCards.add(position);
        reflectFileSelection(selectedFileCards(current));
        clearQuestionSheet();
        prepareQuestions.disabled = !questionSheetSelection();
      });
      label.append(keep, card.prompt);
      row.append(label);
      return row;
    }));
  };
  const clearFileRange = () => {
    skippedFileCards.clear();
    clearQuestionPreview();
    rangeInputs = null;
    rangeControls.replaceChildren();
    rangeStatus.textContent = '';
  };
  const showFileRange = (count: number) => {
    clearFileRange();
    if (count < 2) return;
    const makeSelect = (edge: 'first' | 'last', name: string, index: number) => {
      const field = document.createElement('div');
      const label = document.createElement('label');
      const select = document.createElement('select');
      select.id = `quick-review-file-range-${edge}`;
      label.htmlFor = select.id;
      label.textContent = name;
      select.setAttribute('aria-describedby', 'quick-review-file-range-help');
      for (let number = 1; number <= count; number++) select.add(new Option(String(number), String(number)));
      select.selectedIndex = index;
      field.append(label, select);
      rangeControls.append(field);
      return select;
    };
    rangeInputs = { first: makeSelect('first', 'First card', 0), last: makeSelect('last', 'Last card', count - 1) };
  };
  const drawFiles = () => {
    const active = review !== null;
    const editing = editingCopy();
    form.hidden = active || editing;
    files.hidden = active;
    fileInput.disabled = active || editing || !editorClean() || pairing();
    fileInput.hidden = firstFileLabel.hidden = pairing();
    prepareFile.disabled = active || editing || loading || imported !== null;
    startFile.hidden = imported === null || editing || pairing();
    twoFiles.hidden = active || editing || !imported || imported.cards.length >= MAX_CARDS;
    chooseSecond.disabled = twoFiles.hidden || !editorClean() || secondLoading;
    startTwo.hidden = twoFiles.hidden || !second || secondLoading;
    startTwo.disabled = startTwo.hidden || !editorClean();
    clearSecond.hidden = twoFiles.hidden || !pairing();
    shuffle.disabled = pairing();
    const selection = selectedFileRange();
    const count = imported?.cards.length ?? 0;
    range.hidden = startFile.hidden || active || count < 2;
    range.disabled = range.hidden;
    reflectFileSelection(selectedFileCards(selection));
    drawQuestionPreview(selection);
    editFile.hidden = startFile.hidden;
    editFile.disabled = editFile.hidden || active;
    cancelFile.hidden = editing || (!loading && imported === null);
    copyEditor.hidden = !editing || active;
    practiceCopy.disabled = copyEditor.hidden;
    download.hidden = downloadUrl === null || active || editing;
    copyDownload.hidden = downloadUrl === null || active || !editing;
  };
  const clearDownload = () => {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = null;
    preparedJson = null;
    for (const link of [download, copyDownload]) {
      link.removeAttribute('href');
      link.hidden = true;
    }
  };
  const resetSecond = (message = '') => {
    secondEpoch++;
    secondLoading = false;
    second = null;
    secondInput.value = '';
    twoStatus.textContent = message;
  };
  const clearImported = () => {
    resetSecond();
    fileEpoch++;
    imported = null;
    loading = false;
    fileInput.value = '';
    clearFileRange();
    drawFiles();
  };
  const clearFiles = () => {
    clearDownload();
    for (const { prompt, answer, hint } of copyInputs) {
      prompt.value = '';
      answer.value = '';
      hint.value = '';
    }
    copyInputs.length = 0;
    copyFields.replaceChildren();
    clearImported();
    fileStatus.textContent = '';
  };

  const setEditor = (fields: boolean) => {
    useFields = fields;
    pastedEditor.hidden = fields;
    input.disabled = fields;
    hints.disabled = fields;
    structuredEditor.hidden = !fields;
    structuredEditor.disabled = !fields;
    modeButton.textContent = fields ? 'Use pasted pairs instead' : 'Use separate fields instead';
  };
  let invalidField: HTMLInputElement | HTMLTextAreaElement | undefined;
  const clearEditorError = () => {
    invalidField?.removeAttribute('aria-invalid');
    invalidField?.removeAttribute('aria-errormessage');
    invalidField = undefined;
  };
  const focusEditorError = (field: HTMLInputElement | HTMLTextAreaElement) => {
    invalidField = field;
    field.setAttribute('aria-invalid', 'true');
    field.setAttribute('aria-errormessage', status.id);
    field.focus();
  };
  const focusPasteError = (field: HTMLTextAreaElement, line?: number) => {
    focusEditorError(field);
    const range = line === undefined ? null : quickReviewLineRange(field.value, line);
    if (range) field.setSelectionRange(range.start, range.end);
  };
  const clearEditor = () => {
    clearEditorError();
    input.value = '';
    hints.value = '';
    for (const { prompt, answer, hint } of structuredInputs) {
      prompt.value = '';
      answer.value = '';
      hint.value = '';
    }
    keepMissed.checked = false;
    ratingUndo.checked = false;
    recallFirst.checked = false;
    hintFirst.checked = false;
    swap.checked = false;
    shuffle.checked = false;
  };
  const draw = (deferred = false) => {
    if (!ratings.appliesTo(review)) retireRatingUndo();
    const view = quickReviewView(review);
    card.hidden = view?.kind !== 'card' && view?.kind !== 'recall';
    recallPrevious.hidden = !canRevisitRecall(review);
    recallPrevious.disabled = recallPrevious.hidden;
    recallNext.hidden = view?.kind !== 'recall';
    recallNext.disabled = recallNext.hidden;
    recallNext.textContent = view?.kind === 'recall' && view.number === view.total ? 'Finish recall pass' : 'Next recall prompt';
    feedback.hidden = view?.kind !== 'feedback-ready';
    feedback.disabled = feedback.hidden;
    revisitLast.hidden = feedback.hidden;
    revisitLast.disabled = revisitLast.hidden;
    const visibleAnswer = view?.kind === 'card' ? view.answer : undefined;
    const current = review?.kind === 'card' ? review.remaining[0] : undefined;
    if (current !== scratchCard) clearScratch();
    scratchCard = current;
    scratch.hidden = !current || visibleAnswer !== undefined;
    const blockedOnHint = view?.kind === 'card' && view.requiresHint === true;
    scratchInput.disabled = scratch.hidden;
    scratchReveal.disabled = scratch.hidden || blockedOnHint;
    const visibleHint = view?.kind === 'card' ? view.hint : undefined;
    prompt.textContent = view?.kind === 'card' || view?.kind === 'recall' ? view.prompt : '';
    hint.textContent = visibleHint ?? '';
    hint.hidden = visibleHint === undefined;
    revealHint.hidden = view?.kind !== 'card' || !view.hasHint || visibleHint !== undefined;
    revealHint.disabled = revealHint.hidden;
    answer.textContent = visibleAnswer ?? '';
    answer.hidden = visibleAnswer === undefined;
    reveal.hidden = view?.kind !== 'card' || visibleAnswer !== undefined;
    reveal.disabled = reveal.hidden || blockedOnHint;
    defer.hidden = !canDeferQuickReview(review);
    defer.disabled = defer.hidden;
    scoring.hidden = visibleAnswer === undefined;
    got.disabled = visibleAnswer === undefined;
    needsPractice.disabled = visibleAnswer === undefined;
    if (view?.kind === 'card') {
      const position = 'Card ' + view.number + ' of ' + view.total + '.';
      const instruction = blockedOnHint ? ' Reveal the authored hint before the answer.' : '';
      status.textContent = (deferred ? 'Card moved to the end of this round. ' + position : position) + instruction;
    }
    else if (view?.kind === 'recall') status.textContent = `Recall prompt ${view.number} of ${view.total}.`;
    else if (view?.kind === 'feedback-ready') status.textContent = 'Recall pass complete. Start feedback when ready.';
    else if (view?.kind === 'done') {
      status.textContent = 'Review complete. Got it: ' + view.got + '. Needs practice: ' + view.needsPractice + '.';
    } else status.textContent = '';
    clear.textContent = view?.kind === 'done' ? 'Start over' : 'Clear review';
    retry.hidden = view?.kind !== 'done' || !view.canRetry;
    retry.disabled = retry.hidden;
    missedFile.hidden = retry.hidden;
    prepareMissed.disabled = missedFile.hidden;
    inspectMissed.hidden = retry.hidden;
    if (inspectedReview && inspectedReview !== review) closeMissedInspection();
    if (preparedMissed !== review) clearMissedDownload();
    drawFiles();
  };
  const reset = () => {
    allowRatingUndo = false;
    review = null;
    clearEditor();
    clearFiles();
    files.open = false;
    setEditor(false);
    draw();
  };
  modeButton.addEventListener('click', () => {
    if (panel.hidden || review !== null || editingCopy()) return;
    clearEditor();
    clearFiles();
    setEditor(!useFields);
    status.textContent = '';
    (useFields ? structuredInputs[0]?.prompt : input)?.focus();
  });

  const start = (cards: readonly Card[], authoredOrder = false) => {
    allowRatingUndo = ratingUndo.checked;
    review = beginQuickReview(cards, keepMissed.checked, recallFirst.checked,
      swap.checked ? 'swapped' : 'as-written', !authoredOrder && shuffle.checked ? Math.random : undefined, hintFirst.checked);
    clearEditor();
    clearFiles();
    files.open = false;
    draw();
    prompt.focus();
  };

  const readAuthoredCards = (report: boolean): readonly Card[] | null => {
    if (report) clearEditorError();
    if (useFields) {
      const result = parseStructuredQuickReview(structuredInputs.map(({ prompt, answer, hint }) =>
        ({ prompt: prompt.value, answer: answer.value, hint: hint.value })));
      if (result.ok) return result.cards;
      if (report && result.code === 'bad-field') {
        status.textContent = 'Check the ' + result.field + ' for question ' + result.row +
          ': prompts and answers are required, and each field can contain up to 240 characters.';
        const field = structuredInputs[result.row - 1]?.[result.field];
        if (field) focusEditorError(field);
      }
      return null;
    }
    const parsed = parseQuickReview(input.value);
    if (!parsed.ok) {
      if (report) {
        if (parsed.code === 'bad-line') {
          status.textContent = 'Check line ' + parsed.line + ': use one separator and up to 240 characters per side.';
        } else if (parsed.code === 'empty') status.textContent = 'Enter at least one prompt and answer.';
        else if (parsed.code === 'too-many') status.textContent = 'Use at most 10 pairs.';
        else status.textContent = 'Use no more than 5,000 characters.';
        focusPasteError(input, parsed.code === 'bad-line' ? parsed.line : undefined);
      }
      return null;
    }
    const withHints = addQuickReviewHints(parsed.cards, hints.value);
    if (!withHints.ok) {
      if (report) {
        if (withHints.code === 'bad-line') {
          status.textContent = 'Check hint line ' + withHints.line + ': use up to 240 characters without control characters.';
        } else if (withHints.code === 'too-many') status.textContent = 'Use at most one hint line for each pair.';
        else status.textContent = 'Use at most 2,418 characters for hints.';
        focusPasteError(hints, withHints.code === 'bad-line' ? withHints.line : undefined);
      }
      return null;
    }
    return withHints.cards;
  };

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (panel.hidden || review !== null || editingCopy()) return;
    const cards = readAuthoredCards(true);
    if (cards) start(cards);
  });

  const readCopy = (report: boolean) => {
    const result = validateEditedQuickReview(copyInputs.map(({ prompt, answer, hint }) =>
      ({ prompt: prompt.value, answer: answer.value, hint: hint.value })));
    if (result.ok) return result.cards;
    if (report && result.code === 'bad-field') {
      fileStatus.textContent = `Check the ${result.field} for card ${result.row}: prompts and answers are required; use one line of up to 240 characters per field.`;
      copyInputs[result.row - 1]?.[result.field].focus();
    }
    return null;
  };
  const prepareCards = (cards: readonly Card[], link: HTMLAnchorElement) => {
    preparedJson = encodeQuickReviewFile(cards);
    try {
      const blob = new Blob([preparedJson], { type: 'application/json' });
      if (blob.size > MAX_REVIEW_FILE_BYTES) {
        clearDownload();
        fileStatus.textContent = 'The review file would exceed 32 KiB. Shorten the authored cards.';
        return;
      }
      downloadUrl = URL.createObjectURL(blob);
      link.href = downloadUrl;
      drawFiles();
      fileStatus.textContent = `${cards.length} card(s) ready to download. The JSON file is plaintext.`;
    } catch {
      clearDownload();
      fileStatus.textContent = 'Could not prepare a review file. Nothing was downloaded.';
    }
  };
  prepareFile.addEventListener('click', () => {
    if (!fileToolsAvailable() || editingCopy() || loading || imported !== null) return;
    clearDownload();
    const cards = readAuthoredCards(true);
    if (!cards) {
      fileStatus.textContent = 'Enter valid review cards before preparing a file.';
      return;
    }
    prepareCards(cards, download);
  });
  practiceCopy.addEventListener('click', event => {
    if (!event.isTrusted || practiceCopy.disabled || !copyEditor.contains(practiceCopy) ||
        practiceCopy.closest('[hidden], [inert]') || !fileToolsAvailable() || !editingCopy() ||
        !editorClean() || loading || imported !== null) return;
    const cards = readCopy(true);
    if (cards) start(cards);
  });
  prepareCopy.addEventListener('click', () => {
    if (!fileToolsAvailable() || !editingCopy() || !editorClean()) return;
    clearDownload();
    const cards = readCopy(true);
    if (cards) prepareCards(cards, copyDownload);
  });
  const checkDownload = (event: MouseEvent) => {
    const editing = editingCopy();
    const link = editing ? copyDownload : download;
    let cards: readonly Card[] | null = null;
    if (event.currentTarget === link && fileToolsAvailable() && downloadUrl && !loading && imported === null) {
      if (!editing) cards = readAuthoredCards(false);
      else if (editorClean()) cards = readCopy(false);
    }
    if (!cards || encodeQuickReviewFile(cards) !== preparedJson) {
      event.preventDefault();
      clearDownload();
      fileStatus.textContent = 'The authored cards changed. Prepare a new file to download.';
    }
  };
  download.addEventListener('click', checkDownload);
  copyDownload.addEventListener('click', checkDownload);

  fileInput.addEventListener('change', async () => {
    if (editingCopy()) { fileInput.value = ''; return; }
    const file = fileInput.files?.[0];
    if (!file) { clearImported(); fileStatus.textContent = ''; return; }
    clearDownload();
    const attempt = ++fileEpoch;
    resetSecond();
    imported = null;
    loading = false;
    clearFileRange();
    if (!fileToolsAvailable() || !editorClean()) {
      clearImported();
      if (fileToolsAvailable()) fileStatus.textContent = 'Clear authored fields before opening a file. Nothing was changed.';
      return;
    }
    const { parse, maxBytes, error } = reviewFileParser(file.name);
    const rejectFile = () => {
      clearImported();
      fileStatus.textContent = error;
    };
    if (file.size === 0 || file.size > maxBytes) { rejectFile(); return; }
    loading = true;
    drawFiles();
    fileStatus.textContent = 'Reading the review file on this device…';
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (attempt !== fileEpoch) return;
      if (!fileToolsAvailable() || !editorClean() || fileInput.files?.[0] !== file) {
        clearImported();
        return;
      }
      const cards = parse(bytes);
      if (!cards) { rejectFile(); return; }
      imported = { file, cards };
      loading = false;
      showFileRange(cards.length);
      drawFiles();
      fileStatus.textContent = `${cards.length} card(s) ready. Start when you want to review them.`;
    } catch {
      if (attempt === fileEpoch && fileToolsAvailable()) rejectFile();
    }
  });
  const canPair = () => fileToolsAvailable() && editorClean() && !editingCopy() && !loading &&
    files.contains(twoFiles) && !twoFiles.closest('[hidden], [inert]') && imported !== null &&
    imported.file === fileInput.files?.[0] && imported.cards.length < MAX_CARDS;
  chooseSecond.addEventListener('click', event => {
    // A visible, trusted button opens the real chooser without rendering a second
    // native filename. Paired review hides the first native chooser as well.
    if (event.isTrusted && canPair() && !chooseSecond.disabled) secondInput.click();
  });
  secondInput.addEventListener('change', async () => {
    const source = imported;
    const file = secondInput.files?.[0];
    if (!source || !file || !canPair()) {
      resetSecond();
      drawFiles();
      return;
    }
    const attempt = ++secondEpoch;
    second = null;
    secondLoading = true;
    clearQuestionPreview();
    drawFiles();
    const { parse, maxBytes } = reviewFileParser(file.name);
    const safe = () => attempt === secondEpoch && imported === source && secondInput.files?.[0] === file && canPair();
    const rejectSecond = (message: string) => {
      resetSecond(message);
      drawFiles();
    };
    const invalid = 'The second file is not a valid review file. Your first preview is unchanged.';
    if (file.size === 0 || file.size > maxBytes) {
      rejectSecond(invalid);
      return;
    }
    twoStatus.textContent = 'Reading the second file on this device…';
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!safe()) return;
      const cards = parse(bytes);
      if (!cards) { rejectSecond(invalid); return; }
      if (!combineQuickReviewFiles(source.cards, cards)) {
        rejectSecond('Both files together must contain at most 10 cards. Your first preview is unchanged.');
        return;
      }
      second = { file, cards };
      secondLoading = false;
      twoStatus.textContent = `First file: ${source.cards.length}. Second file: ${cards.length}. ${source.cards.length + cards.length} cards ready. No review started.`;
      drawFiles();
    } catch {
      if (safe()) rejectSecond(invalid);
    }
  });
  clearSecond.addEventListener('click', event => {
    if (!event.isTrusted || !canPair() || !pairing() || clearSecond.hidden) return;
    resetSecond('Second file cleared. Your first preview is unchanged.');
    drawFiles();
    chooseSecond.focus();
  });
  startTwo.addEventListener('click', event => {
    if (!event.isTrusted || !canPair() || startTwo.disabled || startTwo.hidden || secondLoading || !imported ||
        !second || secondInput.files?.[0] !== second.file) return;
    const cards = combineQuickReviewFiles(imported.cards, second.cards);
    if (cards) start(cards, true);
  });
  rangeControls.addEventListener('change', event => {
    if (!fileToolsAvailable() || range.disabled || !rangeInputs ||
        (event.target !== rangeInputs.first && event.target !== rangeInputs.last)) return;
    drawFiles();
  });
  questionSummary.addEventListener('click', event => {
    // Prevent the native disclosure default before the asynchronous toggle event.
    if (questionPreview.hidden || pairing() || !fileToolsAvailable() || swap.checked ||
        !rangeInputs || !selectedFileRange()) event.preventDefault();
  });
  questionPreview.addEventListener('toggle', () => drawQuestionPreview());
  window.addEventListener('hashchange', clearQuestionSheet);
  prepareQuestions.addEventListener('click', event => {
    if (!event.isTrusted || prepareQuestions.disabled) return;
    const selection = questionSheetSelection();
    if (!selection) return;
    clearQuestionSheet();
    const text = encodeQuickReviewQuestions(selection.picks.map(({ card }) => card));
    if (text === null) return;
    try {
      const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
      preparedQuestions = { ...selection, url };
      downloadQuestions.href = url;
      downloadQuestions.hidden = false;
      sheetStatus.textContent = 'Selected prompts only. No answer or hint fields are included. Nothing was downloaded.';
      downloadQuestions.focus();
    } catch {
      clearQuestionSheet();
      sheetStatus.textContent = 'Could not prepare the questions-only text. Nothing was downloaded.';
    }
  });
  downloadQuestions.addEventListener('click', event => {
    const current = questionSheetSelection();
    const prepared = preparedQuestions;
    if (event.isTrusted && current && prepared && !downloadQuestions.hidden &&
        downloadQuestions.getAttribute('href') === prepared.url && current.source === prepared.source &&
        current.picks.length === prepared.picks.length && current.picks.every(({ card, position }, index) =>
          prepared.picks[index]?.card === card && prepared.picks[index]?.position === position)) return;
    event.preventDefault();
    clearQuestionSheet();
  });
  swap.addEventListener('change', () => drawQuestionPreview());
  startFile.addEventListener('click', () => {
    if (!fileToolsAvailable() || !editorClean() || editingCopy() || loading || pairing() || startFile.disabled) return;
    const selected = selectedFileCards();
    if (selected?.length) start(selected);
    else drawFiles();
  });
  const openCopyEditor = (cards: readonly Card[], selectedOnly = false) => {
    clearFiles();
    for (const [index, item] of cards.entries()) {
      const group = document.createElement('fieldset');
      const legend = document.createElement('legend');
      legend.textContent = `Card ${index + 1}`;
      group.append(legend);
      const makeField = (name: string, value: string) => {
        const label = document.createElement('label');
        const field = document.createElement('textarea');
        label.textContent = `${name} ${index + 1}`;
        field.rows = 2;
        field.cols = 16;
        field.maxLength = MAX_FIELD;
        field.value = value;
        label.append(field);
        group.append(label);
        return field;
      };
      copyInputs.push({
        prompt: makeField('Copy prompt', item.prompt),
        answer: makeField('Copy answer', item.answer),
        hint: makeField('Optional copy hint for card', item.hint ?? ''),
      });
      copyFields.append(group);
    }
    drawFiles();
    const scope = selectedOnly ? ' selected' : '';
    fileStatus.textContent = `Editing a copy of ${cards.length}${scope} card(s). The original file is unchanged.`;
    copyInputs[0]?.prompt.focus();
  };
  editFile.addEventListener('click', () => {
    if (!fileToolsAvailable() || !editorClean() || editingCopy() || loading || pairing() || !imported) return;
    openCopyEditor(imported.cards);
  });
  editSelected.addEventListener('click', event => {
    const source = imported;
    if (!event.isTrusted || editSelected.disabled || !files.contains(editSelected) ||
        editSelected.closest('[hidden], [inert]') || !fileToolsAvailable() || !editorClean() ||
        editingCopy() || loading || pairing() || !source) return;
    const cards = selectedFileCards();
    if (!cards?.length || cards.length >= source.cards.length) { drawFiles(); return; }
    openCopyEditor(cards, true);
  });
  copyFields.addEventListener('input', () => {
    if (!fileToolsAvailable() || !editingCopy() || !downloadUrl) return;
    clearDownload();
    fileStatus.textContent = 'The copy changed. Prepare it again before downloading.';
  });
  discardCopy.addEventListener('click', () => {
    if (!fileToolsAvailable() || !editingCopy()) return;
    clearFiles();
    fileStatus.textContent = 'Edits discarded. The original file was not changed.';
    fileInput.focus();
  });
  cancelFile.addEventListener('click', () => {
    if (!fileToolsAvailable() || (!loading && !imported)) return;
    clearImported();
    fileStatus.textContent = 'File preview cleared. No review started.';
    fileInput.focus();
  });
  files.addEventListener('toggle', () => { if (!files.open) clearFiles(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      retireRatingUndo();
      clearScratch();
      clearFiles();
      clearMissedDownload();
    }
  });

  const clearInputError = () => {
    if (panel.hidden || review !== null) return;
    clearEditorError();
    status.textContent = '';
    if (editingCopy()) {
      clearFiles();
      fileStatus.textContent = 'The copy was cleared because the ordinary editor changed.';
    } else if (loading || imported) {
      clearImported();
      fileStatus.textContent = 'File preview cleared because the editor changed.';
    } else if (downloadUrl) {
      clearDownload();
      fileStatus.textContent = 'The authored cards changed. Prepare a new file to download.';
    }
    drawFiles();
  };
  input.addEventListener('input', clearInputError);
  hints.addEventListener('input', clearInputError);
  structuredEditor.addEventListener('input', clearInputError);
  recallPrevious.addEventListener('click', event => {
    if (!event.isTrusted || recallPrevious.disabled || recallPrevious.closest('[hidden], [inert]') ||
        document.visibilityState !== 'visible' || !card.contains(recallPrevious)) return;
    const previous = previousQuickRecall(review);
    if (previous === review) return;
    review = previous;
    draw();
    prompt.focus();
  });
  recallNext.addEventListener('click', () => {
    if (panel.hidden || recallNext.disabled) return;
    const next = advanceQuickRecall(review);
    if (next === review) return;
    review = next;
    draw();
    (review?.kind === 'feedback-ready' ? feedback : prompt).focus();
  });
  revisitLast.addEventListener('click', event => {
    if (!event.isTrusted || revisitLast.disabled || revisitLast.closest('[hidden], [inert]') ||
        document.visibilityState !== 'visible' || !panel.contains(revisitLast)) return;
    const last = revisitLastQuickRecall(review);
    if (last === review) return;
    review = last;
    draw();
    prompt.focus();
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
  defer.addEventListener('click', () => {
    if (panel.hidden || defer.disabled) return;
    const next = deferQuickReview(review);
    if (next === review) return;
    review = next;
    draw(true);
    prompt.focus();
  });
  const revealAnswer = () => {
    if (panel.hidden) return;
    const next = revealQuickReview(review);
    if (next === review) return;
    const typed = scratch.open && !scratch.hidden ? scratchInput.value.slice(0, MAX_FIELD) : '';
    clearScratch();
    review = next;
    draw();
    if (typed.trim()) {
      comparison.textContent = 'Your answer: ' + typed;
      comparison.hidden = false;
      answer.setAttribute('aria-describedby', comparison.id);
    }
    answer.focus();
  };
  reveal.addEventListener('click', revealAnswer);
  scratchReveal.addEventListener('click', event => {
    if (event.isTrusted && scratch.open && !scratch.closest('[hidden], [inert]') && !document.hidden) revealAnswer();
  });
  const score = (choice: 'got' | 'needs-practice') => {
    if (panel.hidden) return;
    const next = ratings.record(review, choice, allowRatingUndo && !document.hidden);
    if (next === review) return;
    review = next;
    draw();
    if (ratings.appliesTo(review)) {
      undoButton?.remove();
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Undo last rating';
      button.addEventListener('click', event => {
        if (!event.isTrusted || undoButton !== button || !panel.contains(button) || document.hidden ||
            button.closest('[hidden], [inert]') || !ratings.appliesTo(review)) return;
        review = ratings.undo(review);
        draw();
        answer.focus();
      });
      undoButton = button;
      card.after(button);
      status.textContent += undoNotice;
    }
    if (review?.kind === 'done') status.focus();
    else prompt.focus();
  };
  got.addEventListener('click', () => score('got'));
  needsPractice.addEventListener('click', () => score('needs-practice'));
  const missedFileAvailable = () =>
    !panel.hidden && !missedFile.hidden && document.visibilityState === 'visible';
  prepareMissed.addEventListener('click', () => {
    if (!missedFileAvailable() || prepareMissed.disabled) return;
    clearMissedDownload();
    const bytes = encodeMissedQuickReviewFile(review);
    if (!bytes) return;
    try {
      missedUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/json' }));
      preparedMissed = review;
      downloadMissed.href = missedUrl;
      downloadMissed.hidden = false;
      missedStatus.textContent = 'Missed-card file ready. Nothing has been downloaded.';
      downloadMissed.focus();
    } catch {
      clearMissedDownload();
      missedStatus.textContent = 'Could not prepare a missed-card file.';
    }
  });
  downloadMissed.addEventListener('click', event => {
    if (!missedFileAvailable() || downloadMissed.hidden || !missedUrl ||
      preparedMissed !== review || downloadMissed.getAttribute('href') !== missedUrl) {
      event.preventDefault();
      clearMissedDownload();
    }
  });
  const takeRetry = (next: Review | null) => {
    if (panel.hidden || retry.disabled || !next || next === review) return;
    allowRatingUndo = false;
    review = next;
    draw();
    prompt.focus();
  };
  retry.addEventListener('click', () => takeRetry(retryQuickReview(review)));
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
