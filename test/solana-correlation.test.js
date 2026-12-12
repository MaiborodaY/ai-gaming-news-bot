import test from 'node:test';
import assert from 'node:assert/strict';
import { weeklyCorrelation } from '../src/solana-correlation.js';

const UNTIL = Date.parse('2026-12-01T21:15:00Z');
const QUARTER = 15 * 60_000;

function candles(pattern) {
  let close = 100;
  return Array.from({ length: 673 }, (_, i) => {
    if (i && i % 4 === 0) close *= 1 + pattern[(i / 4 - 1) % pattern.length];
    return { time: UNTIL + (i - 672) * QUARTER, close };
  });
}

test('weekly correlation compares simple hourly returns, independent of price trends and order', () => {
  const sol = candles([-0.04, 0, 0.08]);
  for (const sign of [-1, 1]) {
    const other = candles([-0.04, 0, 0.08].map(value => 0.01 + sign * value / 2)).reverse();
    const result = weeklyCorrelation(sol, other, UNTIL);
    assert.ok(Math.abs(result - sign) < 1e-12 && Math.abs(result) <= 1);
  }
});

test('orthogonal hourly returns give a numeric zero, even with unrelated intra-hour prices', () => {
  const sol = candles([0.02, -0.01]);
  const other = candles([0.03, 0.03, -0.04, -0.04]);
  for (const [i, candle] of other.entries()) {
    if (i % 4) candle.close *= 2;
  }
  const result = weeklyCorrelation(sol, other, UNTIL);
  assert.ok(Number.isFinite(result) && Math.abs(result) < 1e-12);
});

test('flat prices and constant compounded returns have no defined correlation', () => {
  const sol = candles([0.02, -0.01]);
  assert.equal(weeklyCorrelation(candles([0]), sol, UNTIL), null);
  assert.equal(weeklyCorrelation(sol, candles([0.001]), UNTIL), null);
});

test('all 169 hourly closes must be valid and aligned to the requested end time', () => {
  const sol = candles([0.02, -0.01]);
  for (const index of [0, 320, 672]) {
    assert.equal(weeklyCorrelation(sol, sol.filter((_, i) => i !== index), UNTIL), null);
  }
  for (const close of [0, -1, NaN, Infinity, '100', null]) {
    const other = candles([0.02, -0.01]);
    other[320].close = close;
    assert.equal(weeklyCorrelation(sol, other, UNTIL), null);
  }
  const shifted = sol.map(({ time, close }) => ({ time: time + QUARTER, close }));
  assert.equal(weeklyCorrelation(shifted, sol, UNTIL), null);
  assert.equal(weeklyCorrelation(sol, sol, UNTIL + QUARTER), null);
});
