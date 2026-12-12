import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSolChartUrl } from '../src/solana-chart.js';

const quarters = Array.from({ length: 14 }, (_, index) => ({
  time: Date.parse('2026-12-11T21:15:00Z') + index * 15 * 60_000,
  close: 100 + index / 100,
  turnover: 15_000 + index * 1000
}));

test('SOL chart uses only the last three hours and plots close and quote turnover on separate scales', () => {
  const url = new URL(buildSolChartUrl(quarters, 'bybit'));
  assert.equal(url.origin, 'https://quickchart.io');
  assert.equal(url.searchParams.get('format'), 'png');
  assert.ok(url.href.length < 2000);
  const { data, options } = JSON.parse(url.searchParams.get('c'));
  const [price, volume] = data.datasets;
  assert.equal(data.labels.length, 12);
  assert.equal(data.labels[0], '21:45');
  assert.deepEqual(data.labels.slice(-3), ['00:00', '00:15', '00:30']);
  assert.equal(options.scales.x.title.text, '15 мин · UTC');
  assert.equal(price.label, 'SOL/USDT');
  assert.equal(price.data[0], 100.02);
  assert.equal(price.data.at(-1), 100.13);
  assert.equal(volume.type, 'bar');
  assert.equal(volume.label, 'Оборот, тыс. USDT');
  assert.equal(volume.data[0], 17);
  assert.equal(volume.data.at(-1), 28);
  assert.equal(options.scales[volume.yAxisID].position, 'right');
});

test('SOL chart keeps gaps for missing closes and incomplete turnover intervals', () => {
  const gaps = quarters.filter((_, i) => i !== 3);
  gaps[2] = { ...gaps[2], turnover: null };
  const url = new URL(buildSolChartUrl(gaps, 'kraken'));
  const [price, volume] = JSON.parse(url.searchParams.get('c')).data.datasets;
  assert.equal(price.label, 'SOL/USD');
  assert.equal(volume.label, 'Оборот, тыс. USD');
  assert.deepEqual(price.data.slice(0, 3), [100.02, null, 100.04]);
  assert.deepEqual(volume.data.slice(0, 3), [null, null, 19]);
});

test('SOL chart skips sparse history and unknown markets', () => {
  assert.equal(buildSolChartUrl([], 'bybit'), null);
  assert.equal(buildSolChartUrl(quarters.slice(0, 3), 'kraken'), null);
  assert.equal(buildSolChartUrl(quarters, 'other'), null);
});
