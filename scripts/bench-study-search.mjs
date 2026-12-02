import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStudyStore } from '../apps/desktop/src/study-store.mjs';

const folder = mkdtempSync(join(tmpdir(), 'symind-search-bench-'));
const count = 5_000;
const text = 'synthetic school exercise '.repeat(320);
const backend = openStudyStore(join(folder, 'symind-study.sqlite'));
try {
  for (let index = 0; index < count; index++) {
    backend.create({ title: `Exercise ${index}`, body: text + (index === count - 1 ? 'わたしは日本語を勉強します。ねこがいます。' : '') });
  }
  for (const [label, query, expected] of [
    ['kana hit', 'ねこ', 1], ['kanji hit', '日本語', 1], ['kana miss', 'いぬ', 0],
  ]) {
    const elapsed = [];
    for (let sample = 0; sample < 12; sample++) {
      const start = performance.now();
      const found = backend.search(query);
      elapsed.push(performance.now() - start);
      if (found.length !== expected) throw new Error('Unexpected result in the synthetic search benchmark.');
    }
    elapsed.sort((a, b) => a - b);
    console.log(`${label}: ${count} notes, median ${elapsed[6].toFixed(1)} ms, max ${elapsed.at(-1).toFixed(1)} ms`);
  }
} finally {
  backend.close();
  rmSync(folder, { recursive: true, force: true });
}
