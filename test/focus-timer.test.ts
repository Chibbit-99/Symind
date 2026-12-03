import assert from 'node:assert/strict';
import test from 'node:test';
import { createFocusTimer, DEFAULT_FOCUS_MINUTES, MAX_FOCUS_MINUTES } from '../apps/web/src/focus-timer.ts';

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
