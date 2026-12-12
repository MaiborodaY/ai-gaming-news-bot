import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchReferenceCandles, fetchSolCandles } from '../src/solana-feed.js';

const END = Date.parse('2026-12-01T12:00:00Z');
const MINUTE = 60_000;

function bybitRow(minutesAgo, close = '150', volume = '10', turnover = '1495') {
  return [String(END - minutesAgo * MINUTE), '149', '151', '148', close, volume, turnover];
}

function bybitResult(list) {
  return Response.json({ retCode: 0, result: { category: 'spot', symbol: 'SOLUSDT', list } });
}

test('SOL Bybit asks for one range and orders only completed candles by close time', async () => {
  let requests = 0;
  const candles = await fetchSolCandles('bybit', 1, END + 12_345, 2, async (input) => {
    requests++;
    const url = new URL(input);
    assert.equal(url.origin + url.pathname, 'https://api.bybit.com/v5/market/kline');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      category: 'spot', symbol: 'SOLUSDT', interval: '1', end: String(END - 1), limit: '2'
    });
    return bybitResult([
      bybitRow(0, '500'), bybitRow(1), bybitRow(2, '149', '0', '0'), bybitRow(2, '149', '0', '0'), bybitRow(3)
    ]);
  });
  assert.equal(requests, 1);
  assert.deepEqual(candles, [
    { time: END - MINUTE, close: 149, turnover: 0 },
    { time: END, close: 150, turnover: 1495 }
  ]);
});

test('SOL Kraken uses VWAP times SOL volume and retains the exact week reference', async () => {
  const step = 15 * MINUTE;
  const candles = await fetchSolCandles('kraken', 15, END + 5 * MINUTE, 673, async (input) => {
    const url = new URL(input);
    assert.equal(url.origin + url.pathname, 'https://api.kraken.com/0/public/OHLC');
    assert.equal(url.searchParams.get('pair'), 'SOL/USD');
    assert.equal(url.searchParams.get('interval'), '15');
    assert.equal(url.searchParams.has('since'), false);
    const rows = Array.from({ length: 675 }, (_, i) =>
      [(END - (674 - i) * step) / 1000, '149', '151', '148', '150', '149.5', '20', 100]);
    return Response.json({ error: [], result: { 'SOL/USD': rows, last: END / 1000 } });
  });
  assert.equal(candles.length, 673);
  assert.equal(candles[0].time, END - 7 * 24 * 60 * MINUTE);
  assert.deepEqual(candles.at(-1), { time: END, close: 150, turnover: 2990 });
});

test('SOL feed leaves gaps for invalid times, prices and volumes', async () => {
  const candles = await fetchSolCandles('bybit', 1, END, 10, async () => bybitResult([
    null, bybitRow(8.5), bybitRow(7, ''), bybitRow(6, '0'), bybitRow(5, 'Infinity'),
    bybitRow(4, '150', null), bybitRow(3, '150', '-12'), bybitRow(2, '150', '10', 'NaN'), bybitRow(1)
  ]));
  assert.deepEqual(candles, [{ time: END, close: 150, turnover: 1495 }]);
});

test('SOL feed rejects exchange errors, wrong pairs, malformed and unfinished data', async () => {
  for (const [provider, payload] of [
    ['bybit', { retCode: 10006, result: { list: [bybitRow(1)] } }],
    ['bybit', { retCode: 0, result: { symbol: 'BTCUSDT', list: [bybitRow(1)] } }],
    ['bybit', { retCode: 0, result: { list: [bybitRow(0)] } }],
    ['kraken', { error: ['EService:Unavailable'] }],
    ['kraken', { error: [], result: { BTCUSD: [[(END - MINUTE) / 1000, 1, 1, 1, 1, 1, 1, 1]] } }],
    ['kraken', { error: [], result: { SOLUSD: [[(END - MINUTE) / 1000, 1, 1, 1, 1, null, 2, 1]] } }]
  ]) {
    await assert.rejects(fetchSolCandles(provider, 1, END, 1, async () => Response.json(payload)), /SOL/);
  }
  await assert.rejects(fetchSolCandles('bybit', 1, END, 1, async () => new Response(null, { status: 403 })), /HTTP 403/);
});

test('Bybit BTC and ETH close prices cover exactly a week including both endpoints', async () => {
  for (const symbol of ['BTC', 'ETH']) {
    const candles = await fetchReferenceCandles('bybit', symbol, END + 14 * MINUTE, async input => {
      const url = new URL(input);
      assert.equal(url.origin + url.pathname, 'https://api.bybit.com/v5/market/kline');
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        category: 'spot', symbol: symbol + 'USDT', interval: '15', end: String(END - 1), limit: '673'
      });
      const list = Array.from({ length: 675 }, (_, i) => bybitRow(i * 15, String(1000 - i), null, null));
      return Response.json({ retCode: 0, result: { category: 'spot', symbol: symbol + 'USDT', list } });
    });
    assert.equal(candles.length, 673);
    assert.deepEqual(candles[0], { time: END - 7 * 24 * 60 * MINUTE, close: 327 });
    assert.deepEqual(candles.at(-1), { time: END, close: 999 });
  }
});

test('Kraken BTC and ETH use known USD aliases and ignore other markets, invalid prices and running candles', async () => {
  const row = (minutesAgo, close) => [(END - minutesAgo * MINUTE) / 1000, 100, 100, 100, close];
  for (const [symbol, aliases] of [
    ['BTC', ['BTC/USD', 'BTCUSD', 'XBT/USD', 'XBTUSD', 'XXBTZUSD', 'XXBT/ZUSD']],
    ['ETH', ['ETH/USD', 'ETHUSD', 'XETHZUSD', 'XETH/ZUSD']]
  ]) {
    for (const alias of aliases) {
      const candles = await fetchReferenceCandles('kraken', symbol, END, async input => {
        const url = new URL(input);
        assert.equal(url.origin + url.pathname, 'https://api.kraken.com/0/public/OHLC');
        assert.deepEqual(Object.fromEntries(url.searchParams), {
          pair: symbol + '/USD', assetVersion: '1', interval: '15'
        });
        return Response.json({ error: [], result: {
          SOLUSD: [row(15, 123)], last: END / 1000,
          [alias]: [row(60, '96'), row(45, 'NaN'), row(30, 0), row(15, '99'), row(0, 105)]
        } });
      });
      assert.deepEqual(candles, [{ time: END - 45 * MINUTE, close: 96 }, { time: END, close: 99 }]);
    }
  }
});

test('reference candles reject unsupported assets, wrong markets and exchange errors', async () => {
  await assert.rejects(fetchReferenceCandles('kraken', 'SOL', END, () => assert.fail()), /Invalid reference/);
  const rows = [[(END - 15 * MINUTE) / 1000, 1, 1, 1, 1]];
  await assert.rejects(fetchReferenceCandles('kraken', 'BTC', END, async () =>
    Response.json({ error: [], result: { XETHZUSD: rows, XBTUSDT: rows, 'BTC/EUR': rows } })), /BTC/);
  await assert.rejects(fetchReferenceCandles('bybit', 'ETH', END, async () =>
    Response.json({ retCode: 0, result: { symbol: 'BTCUSDT', list: [bybitRow(15)] } })), /ETH/);
  await assert.rejects(fetchReferenceCandles('bybit', 'BTC', END, async () =>
    Response.json({ retCode: 0, result: { category: 'linear', symbol: 'BTCUSDT', list: [bybitRow(15)] } })), /BTC/);
  await assert.rejects(fetchReferenceCandles('kraken', 'ETH', END, async () =>
    Response.json({ error: ['EService:Unavailable'], result: { ETHUSD: rows } })), /ETH/);
});
