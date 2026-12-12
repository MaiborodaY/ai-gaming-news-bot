import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSolChartUrl } from '../src/solana-chart.js';

const minutes = Array.from({ length: 210 }, (_, index) => ({
  time: Date.parse('2026-12-11T21:01:00Z') + index * 60_000,
  close: 100 + index / 100,
  turnover: 1_000 + index
}));

test('SOL chart uses only the last three hours and plots close and quote turnover on separate scales', () => {
  const url = new URL(buildSolChartUrl(minutes, 'bybit'));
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
  assert.equal(price.data[0], 100.44);
  assert.equal(price.data.at(-1), 102.09);
  assert.equal(volume.type, 'bar');
  assert.equal(volume.label, 'Оборот, тыс. USDT');
  assert.equal(volume.data[0], 15.6);
  assert.equal(volume.data.at(-1), 18);
  assert.equal(options.scales[volume.yAxisID].position, 'right');
});

test('SOL chart keeps gaps for missing closes and incomplete turnover intervals', () => {
  const gaps = minutes.filter((_, i) => i !== 31 && i !== 59);
  const url = new URL(buildSolChartUrl(gaps, 'kraken'));
  const [price, volume] = JSON.parse(url.searchParams.get('c')).data.datasets;
  assert.equal(price.label, 'SOL/USD');
  assert.equal(volume.label, 'Оборот, тыс. USD');
  assert.deepEqual(price.data.slice(0, 3), [100.44, null, 100.74]);
  assert.deepEqual(volume.data.slice(0, 3), [null, null, 16]);
});

test('SOL chart skips sparse history and unknown markets', () => {
  assert.equal(buildSolChartUrl([], 'bybit'), null);
  assert.equal(buildSolChartUrl(minutes.slice(0, 45), 'kraken'), null);
  assert.equal(buildSolChartUrl(minutes, 'other'), null);
});
