const KRAKEN_MARKET_URL = 'https://api.kraken.com/0/public';
const HOUR_SECONDS = 60 * 60;
const WEEK_HOURS = 7 * 24;
const HISTORY_REFERENCES = [
  ['1h', 1, 4],
  ['24h', 24, 1],
  ['7d', WEEK_HOURS, 1]
];

async function fetchKrakenPair(endpoint, asset, params, fetchImpl) {
  const url = new URL(KRAKEN_MARKET_URL + '/' + endpoint);
  url.search = new URLSearchParams({
    pair: asset.krakenPair,
    ...(asset.tokenized ? { asset_class: 'tokenized_asset' } : {}),
    assetVersion: '1',
    ...params
  }).toString();

  const response = await fetchImpl(url.toString(), {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Kraken ' + endpoint + ' API error: HTTP ' + response.status);
  }

  const data = await response.json();
  if (!Array.isArray(data?.error) || data.error.length > 0 ||
      !data.result || typeof data.result !== 'object' || Array.isArray(data.result)) {
    const reason = data?.error?.length ? String(data.error) : 'invalid response';
    throw new Error('Kraken ' + endpoint + ' API error: ' + reason);
  }

  const resultKeys = Object.keys(data.result);
  const pairKey = asset.krakenPair.replace('/', '').toUpperCase();
  const pair = resultKeys.find((key) => key.replace('/', '').toUpperCase() === pairKey);
  if (!pair) {
    const received = resultKeys.filter((key) => key !== 'last').slice(0, 5).join(', ') || 'none';
    throw new Error(`Kraken ${endpoint} response is missing pair ${asset.krakenPair} (received: ${received})`);
  }
  return data.result[pair];
}

function positivePrice(value) {
  const price = typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN;
  return Number.isFinite(price) && price > 0 ? price : null;
}

function percentageChange(price, reference) {
  return reference == null ? null : ((price - reference) / reference) * 100;
}

async function fetchHistoryReferences(asset, currentHour, params, fetchImpl) {
  const candles = await fetchKrakenPair('OHLC', asset, { interval: '60', ...params }, fetchImpl);
  if (!Array.isArray(candles)) {
    throw new Error(`Kraken OHLC response is missing a candle array for ${asset.krakenPair}`);
  }

  const candlesByHour = new Map(candles.filter(Array.isArray).map((candle) => [positivePrice(candle[0]), candle]));
  return Object.fromEntries(HISTORY_REFERENCES.map(([period, hours, priceIndex]) => {
    const candle = candlesByHour.get(currentHour - hours * HOUR_SECONDS);
    return [period, positivePrice(candle?.[priceIndex])];
  }));
}

function missingHistoryPeriods(references) {
  return HISTORY_REFERENCES.map(([period]) => period).filter((period) => references?.[period] == null);
}

export async function fetchKrakenAsset(asset, fetchImpl = fetch) {
  const now = Date.now();
  const currentHour = Math.floor(now / (HOUR_SECONDS * 1000)) * HOUR_SECONDS;
  const [tickerResponse, historyResponse] = await Promise.allSettled([
    fetchKrakenPair('Ticker', asset, {}, fetchImpl),
    fetchHistoryReferences(asset, currentHour, {
      since: String(currentHour - (WEEK_HOURS + 1) * HOUR_SECONDS)
    }, fetchImpl)
  ]);

  if (tickerResponse.status === 'rejected') {
    throw tickerResponse.reason;
  }
  const ticker = tickerResponse.value;
  const price = positivePrice(Array.isArray(ticker?.c) ? ticker.c[0] : undefined);
  if (price === null) {
    throw new Error(`Kraken response is missing ${asset.symbol} price`);
  }

  let references = historyResponse.value;
  let historyError = historyResponse.reason?.message;
  const initialMissingPeriods = missingHistoryPeriods(references);
  if (initialMissingPeriods.length === HISTORY_REFERENCES.length) {
    console.warn('Kraken OHLC retry without since', {
      symbol: asset.symbol,
      missingPeriods: initialMissingPeriods,
      reason: historyError ?? 'No usable hourly reference candles'
    });
    try {
      // The unfiltered response can contain up to 720 hourly candles.
      references = await fetchHistoryReferences(asset, currentHour, {}, fetchImpl);
      historyError = undefined;
    } catch (error) {
      historyError = error?.message;
    }
  }

  const missingPeriods = missingHistoryPeriods(references);
  if (missingPeriods.length) {
    console.warn('Kraken OHLC period data unavailable', {
      symbol: asset.symbol,
      missingPeriods,
      reason: historyError ?? 'Missing or invalid hourly reference candles'
    });
  }

  return {
    id: asset.id,
    name: asset.name,
    symbol: asset.symbol,
    price,
    change1h: percentageChange(price, references?.['1h']),
    change24h: percentageChange(price, references?.['24h']),
    change7d: percentageChange(price, references?.['7d']),
    updatedAt: new Date(now).toISOString()
  };
}
