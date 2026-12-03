import test from 'node:test';
import assert from 'node:assert/strict';

import { fetchKrakenAsset } from '../src/market-kraken.js';

const ANTHROPIC = {
  id: 'antx', name: 'Anthropic xStock', symbol: 'ANTx', krakenPair: 'ANTx/USD', tokenized: true
};
const NOW = '2026-11-25T20:37:00.000Z';
const CURRENT_UTC_HOUR = Date.parse('2026-11-25T20:00:00.000Z') / 1000;
const HOUR_SECONDS = 3600;

function candle(hoursAgo, open, close) {
  return [CURRENT_UTC_HOUR - hoursAgo * HOUR_SECONDS, String(open), '120', '50', String(close), String(close), '100', 3];
}

function candleResponse(candles) {
  return Response.json({ error: [], result: { 'ANTx/USD': candles, last: CURRENT_UTC_HOUR } });
}

function mockKraken(t, {
  ticker = { 'ANTx/USD': { c: ['90', '1'], o: '104', p: ['94', '95'] } },
  candles = [],
  fetchHistory = () => candleResponse(candles)
} = {}) {
  t.mock.method(Date, 'now', () => Date.parse(NOW));
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  const requests = [];
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    requests.push(url);
    assert.equal(url.origin, 'https://api.kraken.com');
    assert.equal(url.searchParams.get('pair'), 'ANTx/USD');
    assert.equal(url.searchParams.get('asset_class'), 'tokenized_asset');
    assert.equal(url.searchParams.get('assetVersion'), '1');
    assert.deepEqual(options.headers, { accept: 'application/json' });

    if (url.pathname === '/0/public/Ticker') {
      return Response.json({ error: [], result: ticker });
    }
    assert.equal(url.pathname, '/0/public/OHLC');
    assert.equal(url.searchParams.get('interval'), '60');
    const since = url.searchParams.get('since');
    if (since !== null) {
      assert.equal(Number(since), CURRENT_UTC_HOUR - 169 * HOUR_SECONDS);
    }
    return fetchHistory(since);
  };
  return { fetchImpl, requests, warnings };
}

function historySinceParams(requests) {
  return requests.filter(({ pathname }) => pathname.endsWith('/OHLC'))
    .map(({ searchParams }) => searchParams.get('since'));
}

test('Anthropic uses Kraken spot xStock data and exact UTC-hour change references', async (t) => {
  const state = mockKraken(t, { candles: [
    candle(168, 72, 65),
    candle(24, 80, 70),
    candle(1, 98, 100),
    candle(0, 88, 93)
  ] });

  assert.deepEqual(await fetchKrakenAsset(ANTHROPIC, state.fetchImpl), {
    id: 'antx',
    name: 'Anthropic xStock',
    symbol: 'ANTx',
    price: 90,
    change1h: -10,
    change24h: 12.5,
    change7d: 25,
    updatedAt: NOW
  });
  assert.deepEqual(state.requests.map(({ pathname }) => pathname).sort(), ['/0/public/OHLC', '/0/public/Ticker']);
  assert.deepEqual(historySinceParams(state.requests), [String(CURRENT_UTC_HOUR - 169 * HOUR_SECONDS)]);
  assert.deepEqual(state.warnings, []);
});

test('a failed ranged OHLC request can recover all periods without since', async (t) => {
  const state = mockKraken(t, {
    fetchHistory: (since) => since !== null ? new Response(null, { status: 503 }) : candleResponse([
      candle(300, 58, 60),
      candle(168, 72, 65),
      candle(24, 80, 70),
      candle(1, 98, 100),
      candle(0, 88, 93)
    ])
  });

  const { price, change1h, change24h, change7d } = await fetchKrakenAsset(ANTHROPIC, state.fetchImpl);
  assert.deepEqual({ price, change1h, change24h, change7d }, { price: 90, change1h: -10, change24h: 12.5, change7d: 25 });
  assert.deepEqual(historySinceParams(state.requests), [String(CURRENT_UTC_HOUR - 169 * HOUR_SECONDS), null]);
  assert.deepEqual(state.warnings, [[
    'Kraken OHLC retry without since',
    { symbol: 'ANTx', missingPeriods: ['1h', '24h', '7d'], reason: 'Kraken OHLC API error: HTTP 503' }
  ]]);
});

test('OHLC does not use a different instrument when the requested pair is absent', async (t) => {
  const state = mockKraken(t, {
    fetchHistory: (since) => since !== null
      ? Response.json({ error: [], result: { 'ANT/USD': [candle(24, 45, 50)], last: CURRENT_UTC_HOUR } })
      : candleResponse([candle(24, 80, 70)])
  });

  const asset = await fetchKrakenAsset(ANTHROPIC, state.fetchImpl);
  assert.equal(asset.change24h, 12.5);
  assert.equal(asset.change1h, null);
  assert.equal(asset.change7d, null);
  assert.match(state.warnings[0][1].reason, /missing pair ANTx\/USD \(received: ANT\/USD\)/);
  assert.deepEqual(state.warnings[1][1].missingPeriods, ['1h', '7d']);
});

test('keeps available periods from partial OHLC without repeating the request', async (t) => {
  const state = mockKraken(t, {
    candles: [candle(168, 72, 65), candle(24, 0, 70), candle(1, 98, 100)]
  });

  const asset = await fetchKrakenAsset(ANTHROPIC, state.fetchImpl);
  assert.equal(asset.change1h, -10);
  assert.equal(asset.change24h, null);
  assert.equal(asset.change7d, 25);
  assert.deepEqual(historySinceParams(state.requests), [String(CURRENT_UTC_HOUR - 169 * HOUR_SECONDS)]);
  assert.deepEqual(state.warnings[0][1].missingPeriods, ['24h']);
});

test('missing Anthropic reference candles leave changes unknown', async (t) => {
  const state = mockKraken(t, { candles: [
    candle(167, 70, 73),
    candle(25, 80, 89),
    candle(2, 98, 99),
    candle(0, 90, 91)
  ] });
  const asset = await fetchKrakenAsset(ANTHROPIC, state.fetchImpl);

  assert.equal(asset.price, 90);
  assert.equal(asset.change1h, null);
  assert.equal(asset.change24h, null);
  assert.equal(asset.change7d, null);
  assert.deepEqual(historySinceParams(state.requests), [String(CURRENT_UTC_HOUR - 169 * HOUR_SECONDS), null]);
});

test('the spot quote remains available when both OHLC requests fail', async (t) => {
  const state = mockKraken(t, {
    fetchHistory: (since) => since !== null
      ? new Response(null, { status: 503 })
      : Response.json({ error: ['EService:Unavailable'] })
  });
  const asset = await fetchKrakenAsset(ANTHROPIC, state.fetchImpl);
  assert.equal(asset.price, 90);
  assert.equal(asset.change1h, null);
  assert.equal(asset.change24h, null);
  assert.equal(asset.change7d, null);
  assert.deepEqual(historySinceParams(state.requests), [String(CURRENT_UTC_HOUR - 169 * HOUR_SECONDS), null]);
  assert.deepEqual(state.warnings[1], [
    'Kraken OHLC period data unavailable',
    { symbol: 'ANTx', missingPeriods: ['1h', '24h', '7d'], reason: 'Kraken OHLC API error: EService:Unavailable' }
  ]);
});

test('missing xStock trade price fails instead of using an OHLC or equity quote', async (t) => {
  const state = mockKraken(t, {
    ticker: { 'ANT/USD': { c: ['83', '1'] }, 'ANTx/USD': { c: ['0', '1'], o: '104' } },
    candles: [candle(0, 90, 91)]
  });

  await assert.rejects(fetchKrakenAsset(ANTHROPIC, state.fetchImpl), /missing ANTx price/);
});

test('public Kraken API errors are reported as feed errors', async () => {
  const fetchImpl = async (input) => new URL(input).pathname === '/0/public/Ticker'
    ? Response.json({ error: ['EQuery:Unknown asset pair'] })
    : Response.json({ error: [], result: { 'ANTx/USD': [] } });

  await assert.rejects(fetchKrakenAsset(ANTHROPIC, fetchImpl), /Kraken Ticker API error: EQuery:Unknown asset pair/);
});
