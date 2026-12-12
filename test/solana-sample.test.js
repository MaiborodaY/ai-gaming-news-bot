import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSolSample } from '../src/solana.js';

const END = Date.parse('2026-12-10T12:15:00Z');
const MINUTE = 60_000;
const QUARTER = 15 * MINUTE;

function environment(snapshot) {
  return {
    SOLANA_CHANNEL_ID: '@solanachanges',
    DRAFTS: {
      async get(key) {
        assert.equal(key, 'solana:v1:@solanachanges');
        return JSON.stringify(snapshot);
      },
      async put() { assert.fail('A sample must never advance the SOL checkpoint'); }
    }
  };
}

function history(end = END) {
  const closes = { 0: 120, 1: 100, 4: 125, 96: 96, 672: 80 };
  return Array.from({ length: 673 }, (_, i) => ({
    time: end - i * QUARTER, close: closes[i] ?? 119, turnover: i ? 100 : 150
  })).reverse();
}

test('a current SOL checkpoint gives a read-only sample with exact changes, chart and link', async t => {
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected network request'));
  const comparison = { sol: 25, btc: { day: 30, correlation: 0.815 }, eth: { day: -1, correlation: -0.1 } };
  const env = environment({ provider: 'kraken', until: END, history: history(), comparison, levels: { volume: 5 } });
  const result = await buildSolSample(env, END + QUARTER + MINUTE - 1);
  assert.equal(result.until, END);
  assert.equal(result.provider, 'kraken');
  const { text, entities } = result.post;
  assert.match(text, /^🧪 Тест · Solana \(SOL\)\n/);
  assert.match(text, /12:15 UTC · 120,00 USD/);
  assert.match(text, /15 мин \+20,00% • 1 ч -4,00% • 24 ч \+25,00% • 7 дн\. \+50,00%/);
  assert.match(text, /Оборот за 15 мин · 150 USD/);
  assert.match(text, /100 USD · сейчас ×1,50/);
  assert.match(text, /SOL отстаёт от BTC на 5,00 п\. п\./);
  assert.match(text, /SOL и BTC 0,82 • SOL и ETH -0,10/);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  assert.doesNotMatch(text, /🚀|🔥|🔴|🟢/);
  const [bold, link] = entities;
  assert.equal(text.slice(bold.offset, bold.offset + bold.length), '🧪 Тест · Solana (SOL)');
  assert.equal(text.slice(link.offset, link.offset + link.length), 'Открыть график');
  assert.equal(new URL(link.url).searchParams.get('symbol'), 'KRAKEN:SOLUSD');
  const { data } = JSON.parse(new URL(result.chartUrl).searchParams.get('c'));
  assert.equal(data.labels.at(-1), '12:15');
  assert.equal(data.datasets[0].data.at(-1), 120);
});

test('at the end of the finalization delay, refresh only 15m candles and fall back on stale data', async t => {
  const env = environment({ provider: 'bybit', until: END - QUARTER, history: history(END - QUARTER) });
  const calls = [];
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    calls.push([url.hostname, url.searchParams.get('interval'), url.searchParams.get('pair')]);
    if (url.hostname === 'api.bybit.com') {
      return Response.json({ retCode: 0, result: { list: [[END - 2 * QUARTER, 1, 1, 1, 1, 1, 1]] } });
    }
    const rows = history().slice(-12).map(({ time, close }) =>
      [(time - QUARTER) / 1000, close, close, close, close, 100, 11, 5]);
    rows.push([END / 1000, 999, 999, 999, 999, 999, 1, 1]);
    return Response.json({ error: [], result: { [url.searchParams.get('pair')]: rows } });
  });
  const result = await buildSolSample(env, END + MINUTE);
  assert.deepEqual(calls, [['api.bybit.com', '15', null], ['api.kraken.com', '15', 'SOL/USD'],
    ['api.kraken.com', '15', 'BTC/USD'], ['api.kraken.com', '15', 'ETH/USD']]);
  assert.equal(result.provider, 'kraken');
  assert.equal(result.until, END);
  assert.match(result.post.text, /120,00 USD/);
  assert.match(result.post.text, /Оборот за 15 мин · 1\s100 USD/);
  assert.doesNotMatch(result.post.text, /USDT|999|Обычно|×|24 ч|7 дн|undefined|NaN/);
});

test('a sparse SOL snapshot reports only observed figures and never invents a chart or alert', async t => {
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    assert.equal(url.searchParams.get('end'), String(END - 1));
    assert.equal(url.searchParams.get('limit'), '673');
    return Response.json({ retCode: 0, result: { list: [[END - QUARTER, 100, 100, 100, 100, 1, 100]] } });
  });
  const result = await buildSolSample(environment(null), END + MINUTE);
  assert.equal(result.chartUrl, null);
  assert.match(result.post.text, /Bybit Spot · SOL\/USDT/);
  assert.doesNotMatch(result.post.text, /%|×|undefined|NaN/);
});

test('a preview with a pre-upgrade snapshot fetches both comparisons, without changing SOL state', async t => {
  const env = environment({ provider: 'kraken', until: END, history: history() });
  const pairs = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const pair = new URL(input).searchParams.get('pair');
    pairs.push(pair);
    const rows = history().map(({ time, close }) => [(time - QUARTER) / 1000, 0, 0, 0, close * 3]);
    return Response.json({ error: [], result: { [pair]: rows } });
  });
  const { post } = await buildSolSample(env, END + MINUTE);
  assert.deepEqual(pairs, ['BTC/USD', 'ETH/USD']);
  assert.match(post.text, /SOL \+25,00% • BTC \+25,00% • ETH \+25,00%/);
  assert.match(post.text, /SOL и BTC 1,00 • SOL и ETH 1,00/);
  assert.doesNotMatch(post.text, /опережает|отстаёт/);
});

test('a SOL sample never presents old prices as fresh if both providers fail', async t => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const env = environment({ provider: 'bybit', until: END, history: history(END - QUARTER) });
  await assert.rejects(buildSolSample(env, END + MINUTE), /HTTP 503/);
});
