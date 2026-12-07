import assert from 'node:assert/strict';
import test from 'node:test';
import { createFocusTimer, DEFAULT_BREAK_MINUTES, DEFAULT_FOCUS_MINUTES, MAX_BREAK_MINUTES, MAX_FOCUS_MINUTES } from '../apps/web/src/focus-timer.ts';

test('focus duration is an explicit whole number within the supported minute range', () => {
  const timer = createFocusTimer(() => 0);
  assert.deepEqual(timer.snapshot(), { phase: 'ready', remainingMs: 25 * 60_000, minutes: DEFAULT_FOCUS_MINUTES });
  timer.reset(MAX_FOCUS_MINUTES);
  for (const invalid of [0, -1, 1.5, MAX_FOCUS_MINUTES + 1, Infinity, NaN]) {
    assert.throws(() => timer.reset(invalid), /1 to 120/);
  }
  assert.deepEqual(timer.snapshot(), { phase: 'ready', remainingMs: 120 * 60_000, minutes: MAX_FOCUS_MINUTES });
  timer.reset(1);
  assert.equal(timer.snapshot().remainingMs, 60_000);
});

test('delayed ticks and repeated start do not reset or stretch the countdown', () => {
  let now = 100;
  const timer = createFocusTimer(() => now);
  timer.reset(1);
  timer.start();
  now += 17_450;
  timer.start();
  assert.deepEqual(timer.snapshot(), { phase: 'running', remainingMs: 42_550, minutes: 1 });
  now += 42_549;
  assert.equal(timer.snapshot().remainingMs, 1);
  now += 100_000;
  assert.deepEqual(timer.snapshot(), { phase: 'complete', remainingMs: 0, minutes: 1 });
  timer.start();
  assert.deepEqual(timer.snapshot(), { phase: 'running', remainingMs: 60_000, minutes: 1 });
});

test('pause freezes remaining time and reset stops the timer without carrying elapsed time', () => {
  let now = 0;
  const timer = createFocusTimer(() => now);
  timer.reset(2);
  timer.start();
  now += 35_000;
  timer.pause();
  now += 90_000;
  timer.pause();
  assert.deepEqual(timer.snapshot(), { phase: 'paused', remainingMs: 85_000, minutes: 2 });
  timer.start();
  now += 20_000;
  assert.deepEqual(timer.snapshot(), { phase: 'running', remainingMs: 65_000, minutes: 2 });
  timer.reset();
  now += 180_000;
  assert.deepEqual(timer.snapshot(), { phase: 'ready', remainingMs: 120_000, minutes: 2 });
});

test('focus completion only makes a bounded optional break available; no timer restarts on its own', () => {
  let now = 0;
  const timer = createFocusTimer(() => now);
  timer.reset(12);
  assert.equal(timer.startBreak(DEFAULT_BREAK_MINUTES), false);
  timer.start();
  now += 6 * 60_000;
  assert.equal(timer.startBreak(DEFAULT_BREAK_MINUTES), false);
  timer.pause();
  assert.equal(timer.startBreak(DEFAULT_BREAK_MINUTES), false);
  timer.start();
  now += 6 * 60_000;
  assert.deepEqual(timer.snapshot(), { phase: 'complete', remainingMs: 0, minutes: 12 });
  now += 60 * 60_000;
  assert.equal(timer.snapshot().phase, 'complete');
  assert.equal(timer.kind(), 'focus');
  for (const invalid of [0, -1, 1.5, MAX_BREAK_MINUTES + 1, Infinity, NaN]) {
    assert.throws(() => timer.startBreak(invalid), /1 to 30/);
  }
  assert.equal(timer.snapshot().phase, 'complete');
  assert.equal(timer.startBreak(DEFAULT_BREAK_MINUTES), true);
  assert.equal(timer.kind(), 'break');
  assert.deepEqual(timer.snapshot(), { phase: 'running', remainingMs: 5 * 60_000, minutes: DEFAULT_BREAK_MINUTES });
  assert.equal(timer.startBreak(MAX_BREAK_MINUTES), false);
  now += 115_000;
  timer.pause();
  now += 30_000;
  assert.deepEqual(timer.snapshot(), { phase: 'paused', remainingMs: 185_000, minutes: DEFAULT_BREAK_MINUTES });
  timer.start();
  now += 185_000;
  assert.deepEqual(timer.snapshot(), { phase: 'complete', remainingMs: 0, minutes: DEFAULT_BREAK_MINUTES });
  now += 60 * 60_000;
  assert.equal(timer.kind(), 'break');
  assert.equal(timer.snapshot().phase, 'complete');
  assert.equal(timer.startBreak(DEFAULT_BREAK_MINUTES), false);
  timer.start();
  assert.equal(timer.kind(), 'focus');
  assert.deepEqual(timer.snapshot(), { phase: 'running', remainingMs: 12 * 60_000, minutes: 12 });
});

test('reset during a break stops the timer and keeps or resets the selected focus duration', () => {
  let now = 0;
  const timer = createFocusTimer(() => now);
  timer.reset(9);
  timer.start();
  now += 9 * 60_000;
  assert.equal(timer.startBreak(MAX_BREAK_MINUTES), true);
  assert.equal(timer.snapshot().remainingMs, 30 * 60_000);
  timer.reset();
  now += 30 * 60_000;
  assert.equal(timer.kind(), 'focus');
  assert.deepEqual(timer.snapshot(), { phase: 'ready', remainingMs: 9 * 60_000, minutes: 9 });
  timer.reset(DEFAULT_FOCUS_MINUTES);
  assert.deepEqual(timer.snapshot(), { phase: 'ready', remainingMs: 25 * 60_000, minutes: DEFAULT_FOCUS_MINUTES });
});

test('quick durations prepare without starting and cannot interrupt an active or paused timer', () => {
  let now = 0;
  const timer = createFocusTimer(() => now);
  assert.equal(timer.chooseQuickDuration(15), true);
  now += 60_000;
  assert.deepEqual(timer.snapshot(), { phase: 'ready', remainingMs: 15 * 60_000, minutes: 15 });
  for (const invalid of [0, 7, 25.5, 120, NaN]) assert.equal(timer.chooseQuickDuration(invalid), false);
  timer.start();
  now += 30_000;
  assert.equal(timer.chooseQuickDuration(5), false);
  assert.deepEqual(timer.snapshot(), { phase: 'running', remainingMs: 870_000, minutes: 15 });
  timer.pause();
  now += 900_000;
  assert.equal(timer.chooseQuickDuration(25), false);
  assert.deepEqual(timer.snapshot(), { phase: 'paused', remainingMs: 870_000, minutes: 15 });
  timer.start();
  now += 870_000;
  assert.equal(timer.startBreak(1), true);
  assert.equal(timer.chooseQuickDuration(5), false);
  now += 60_000;
  assert.equal(timer.chooseQuickDuration(5), true);
  assert.equal(timer.kind(), 'focus');
  assert.deepEqual(timer.snapshot(), { phase: 'ready', remainingMs: 300_000, minutes: 5 });
});
