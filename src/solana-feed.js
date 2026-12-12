// Kraken may return legacy REST asset codes even when requested by display name.
const KRAKEN_PAIRS = {
  SOL: ['SOL/USD', 'SOLUSD'],
  BTC: ['BTC/USD', 'BTCUSD', 'XBT/USD', 'XBTUSD', 'XXBT/ZUSD', 'XXBTZUSD'],
  ETH: ['ETH/USD', 'ETHUSD', 'XETH/ZUSD', 'XETHZUSD']
};
const WEEKLY_QUARTERS = 7 * 24 * 4 + 1;

function number(value) {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() ? Number(value) : NaN;
}

function readCandles(data, bybit, symbol) {
  if (bybit) {
    const result = data?.result;
    if (data?.retCode !== 0 || (result?.symbol && result.symbol !== symbol + 'USDT') ||
        (result?.category && result.category !== 'spot')) {
      throw new Error(`Bybit ${symbol}USDT kline API error`);
    }
    return result?.list;
  }
  if (!Array.isArray(data?.error) || data.error.length) {
    throw new Error(`Kraken ${symbol}/USD OHLC API error`);
  }
  for (const pair of KRAKEN_PAIRS[symbol]) {
    if (Array.isArray(data.result?.[pair])) return data.result[pair];
  }
  throw new Error(`Kraken OHLC response missing ${symbol}/USD`);
}

// Both exchanges timestamp candles at the open. Consumers use the close time in UTC ms.
async function fetchCandles(provider, symbol, interval, until, limit, fetchImpl) {
  const bybit = provider === 'bybit';
  if ((!bybit && provider !== 'kraken') || ![1, 15].includes(interval) ||
      !Number.isSafeInteger(until) || until <= 0 || !Number.isInteger(limit) || limit < 1 || limit > 700) {
    throw new Error(`Invalid ${symbol} candle request`);
  }
  const step = interval * 60_000;
  const end = Math.floor(until / step) * step;
  const start = end - limit * step;
  const url = new URL(bybit ? 'https://api.bybit.com/v5/market/kline' : 'https://api.kraken.com/0/public/OHLC');
  // Kraken's unfiltered window (up to 720 rows) covers even the weekly baseline.
  // Limit it by timestamp below and exclude the running candle.
  url.search = new URLSearchParams(bybit
    ? { category: 'spot', symbol: symbol + 'USDT', interval, end: end - 1, limit }
    : { pair: symbol + '/USD', assetVersion: '1', interval }
  ).toString();

  const response = await fetchImpl(url.toString(), {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`${provider} ${symbol} candles: HTTP ${response.status}`);
  }
  const rows = readCandles(await response.json(), bybit, symbol);
  const candles = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!Array.isArray(row)) continue;
    const open = number(row[0]) * (bybit ? 1 : 1000);
    if (!Number.isSafeInteger(open) || open <= 0 || open % step || open < start || open >= end) continue;

    const time = open + step;
    const close = number(row[4]);
    if (!Number.isFinite(close) || close <= 0) continue;
    if (symbol !== 'SOL') {
      candles.set(time, { time, close });
      continue;
    }

    const volume = number(row[bybit ? 5 : 6]);
    // Bybit supplies quote turnover. Kraken supplies VWAP and base volume in SOL.
    const vwap = bybit ? null : number(row[5]);
    if (!bybit && vwap < 0) continue;
    const turnover = bybit ? number(row[6]) : vwap * volume;
    if (!Number.isFinite(volume) || volume < 0 ||
        !Number.isFinite(turnover) || turnover < 0 || (volume === 0) !== (turnover === 0)) continue;
    candles.set(time, { time, close, turnover });
  }
  if (!candles.size) throw new Error(`${provider} has no closed ${symbol} candles`);
  return Array.from(candles.values()).sort((a, b) => a.time - b.time);
}

export function fetchSolCandles(provider, interval, until, limit, fetchImpl = fetch) {
  return fetchCandles(provider, 'SOL', interval, until, limit, fetchImpl);
}

export async function fetchReferenceCandles(provider, symbol, until, fetchImpl = fetch) {
  if (symbol !== 'BTC' && symbol !== 'ETH') throw new Error('Invalid reference symbol');
  return fetchCandles(provider, symbol, 15, until, WEEKLY_QUARTERS, fetchImpl);
}
