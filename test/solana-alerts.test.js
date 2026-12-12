import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeSolWindow, formatSolAlert } from '../src/solana-alerts.js';

const MINUTE = 60_000;
const FROM = Date.parse('2026-12-01T21:00:00Z');

function scan({ close = () => 100, turnover = () => 1000, levels } = {}) {
  const candles = step => Array.from({ length: (step === 1 ? 90 : 673) }, (_, index) => {
    const minute = 30 - step * index;
    return { time: FROM + minute * MINUTE, close: close(minute), turnover: turnover(minute) };
  }).reverse();
  return analyzeSolWindow(candles(1), candles(15), FROM, levels);
}

test('hourly moves in either direction fire at 2.5% and upgrade at 5% without repeating', () => {
  for (const sign of [-1, 1]) {
    // Keep the 5m reference flat and change only the hourly reference.
    const at = (move, levels) => scan({ close: m => m >= -59 && m <= -30 ? 100 : 100 + move * sign, levels });
    assert.equal(at(2.49).alert, null);
    const first = at(2.5);
    assert.deepEqual(first.alert.moves.map(m => m.delta), [sign * 2.5]);
    assert.equal(at(2.7, first.levels).alert, null);
    const upgrade = at(5, first.levels);
    assert.equal(upgrade.alert.moves.find(m => m.rule.minutes === 60).delta, sign * 5);
    assert.equal(at(6, upgrade.levels).alert, null);
    assert.equal(at(6).alert.moves.filter(m => m.rule.minutes === 60).length, 1);
  }
});

test('a brief 5-minute jump, its reversal and a recovered spot price survive a 30-minute poll', () => {
  const { alert } = scan({ close: m => m === 4 ? 102.2 : 100 });
  assert.deepEqual(alert.moves.map(m => [m.rule.minutes, m.time]), [
    [5, FROM + 4 * MINUTE], [5, FROM + 9 * MINUTE]
  ]);
  assert.equal(alert.close, 100);
  const { text } = formatSolAlert(alert, 'bybit');
  assert.match(text, /SOL \+2,20% за 5 мин/);
  assert.match(text, /21:04 UTC · 100,00 → 102,20 USDT/);
  assert.match(text, /21:30 UTC · 100,00 USDT/);
});

test('a quiet interval of at least 15 minutes rearms the hourly rule, reversals fire immediately', () => {
  const levels = { 60: { level: 2.5, direction: 1 } };
  const at = (duration, target) => scan({
    close: m => m >= -59 && m <= -30 && m + 60 > duration ? target : 100, levels
  });
  assert.equal(at(14, 97).alert, null);
  assert.equal(at(16, 97).alert.moves[0].rule.minutes, 60);
  assert.equal(at(0, 103).alert.moves[0].delta < 0, true);
  assert.deepEqual(levels, { 60: { level: 2.5, direction: 1 } });
});

test('daily comparison catches a gradual move at the first 15-minute close, including exact threshold', () => {
  const { alert } = scan({ close: m => m === 15 - 1440 ? 100 : 95 });
  assert.deepEqual(alert.moves.map(m => [m.rule.minutes, m.delta, m.time]), [[1440, -5, FROM + 15 * MINUTE]]);
  assert.equal(alert.day, 0);
});

test('relative turnover uses the preceding 96 intervals and the same 15m price change', () => {
  const at = (ratio, delta, levels) => scan({
    turnover: m => m === 30 ? ratio * 1000 : 1000,
    close: m => m === 30 ? 100 + delta : 100, levels
  });
  assert.equal(at(2.99, -1.5).alert, null);
  assert.equal(at(3, 0.99).alert, null);
  assert.equal(at(3, -1).alert.volume.level, 3);
  assert.equal(at(5, 0).alert.volume.level, 5);
  assert.equal(at(10, 0).alert.volume.level, 10);
  assert.equal(scan({ turnover: () => 0 }).alert, null);
  const { alert } = scan({ turnover: m => m === 15 ? 5200 : m <= -48 * 15 ? 800 : 1200 });
  assert.equal(alert.volume.median, 1000);
  assert.equal(alert.volume.ratio, 5.2);
  assert.equal(alert.volume.time, FROM + 15 * MINUTE);
});

test('a volume episode escalates only once per level and resets below 2x', () => {
  const at = (ratio, levels) => scan({ turnover: m => m > 0 ? 1000 * ratio : 1000, levels });
  const first = at(5);
  assert.equal(at(6, first.levels).alert, null);
  const strong = at(10, first.levels);
  assert.equal(strong.alert.volume.level, 10);
  assert.equal(at(12, strong.levels).alert, null);
  const quiet = at(1.9, strong.levels);
  assert.equal(at(5, quiet.levels).alert.volume.level, 5);
});

test('multiple price levels and a volume spike share a single caption and a venue-specific link', () => {
  const { alert } = scan({
    close: m => m <= 0 ? 100 : m <= 5 ? 102.5 : 106,
    turnover: m => m === 15 ? 10000 : 1000
  });
  const { text, entities } = formatSolAlert(alert, 'kraken');
  assert.match(text, /SOL \+6,00% за час/);
  assert.doesNotMatch(text, /2,50% за час/);
  assert.match(text, /Оборот за 15 мин ×10,00/);
  assert.match(text, /7 дн\. \+6,00%/);
  assert.match(text, /Kraken Spot · SOL\/USD/);
  assert.ok(text.length < 1000);
  const [bold, link] = entities;
  assert.equal(text.slice(bold.offset, bold.length), text.split('\n')[0]);
  assert.equal(text.slice(link.offset, link.offset + link.length), 'Открыть график');
  assert.equal(new URL(link.url).searchParams.get('symbol'), 'KRAKEN:SOLUSD');
});
