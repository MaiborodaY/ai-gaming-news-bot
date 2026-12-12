import { weeklyCorrelation } from './solana-correlation.js';
import { fetchReferenceCandles } from './solana-feed.js';

const QUARTER = 15 * 60_000;
const HOUR = 4 * QUARTER;
const SOL_THRESHOLD = 2;
const OTHER_THRESHOLD = 0.2;

function changes(history, until, from) {
  const prices = new Map(history.map(c => [c.time, c.close]));
  function delta(end, period) {
    const now = prices.get(end);
    const base = prices.get(end - period);
    if (!(now > 0 && base > 0)) return null;
    return Number(((now / base - 1) * 100).toFixed(8));
  }
  const hours = new Map();
  for (let time = from + QUARTER; time <= until; time += QUARTER) {
    hours.set(time, delta(time, HOUR));
  }
  return { hours, day: delta(until, 24 * HOUR) };
}

async function reference(symbol, provider, history, until, from) {
  try {
    const candles = await fetchReferenceCandles(provider, symbol, until);
    if (candles.at(-1)?.time !== until) throw new Error('Stale reference data');
    return { ...changes(candles, until, from), correlation: weeklyCorrelation(history, candles, until) };
  } catch (error) {
    // A reference outage must never block the original price and turnover alerts.
    console.warn('SOL comparison unavailable', { provider, symbol, reason: error.message });
    return null;
  }
}

// Two consecutive non-divergent quarters rearm the alert. Missing evidence
// neither triggers an alert nor counts as a quiet quarter.
function detectDivergence(solHours, btc, eth, levels) {
  let event = null;
  for (const [time, sol] of solHours) {
    const bitcoin = btc?.hours.get(time);
    const ether = eth?.hours.get(time);
    const active = levels.divergence;
    const candidate = Math.abs(sol) >= SOL_THRESHOLD;
    if (sol === null || (candidate && (!Number.isFinite(bitcoin) || !Number.isFinite(ether)))) {
      if (active) delete active.quietSince;
      continue;
    }
    const direction = Math.sign(sol);
    if (!candidate || direction * bitcoin > -OTHER_THRESHOLD || direction * ether > -OTHER_THRESHOLD) {
      if (active) {
        if (time - active.quietSince === QUARTER) delete levels.divergence;
        else active.quietSince = time;
      }
      continue;
    }
    if (active?.direction !== direction) {
      event = { time, sol, bitcoin, ether };
      levels.divergence = { direction };
    } else {
      delete active.quietSince;
    }
  }
  return event;
}

// Manual previews don't pass alert state. During quiet checks SOL alone
// determines that divergence is impossible, so skip both exchange calls.
export async function compareSolMarket(provider, history, { from, levels, hasAlert } = {}) {
  const until = history.at(-1).time;
  const sol = changes(history, until, from ?? until);
  const needed = !levels || hasAlert || [...sol.hours.values()].some(delta => Math.abs(delta) >= SOL_THRESHOLD);
  const [btc, eth] = needed ? await Promise.all(
    ['BTC', 'ETH'].map(symbol => reference(symbol, provider, history, until, from ?? until))
  ) : [];
  const divergence = levels ? detectDivergence(sol.hours, btc, eth, levels) : null;
  const summary = asset => asset ? { day: asset.day, correlation: asset.correlation } : null;
  const comparison = btc || eth ? { sol: sol.day, btc: summary(btc), eth: summary(eth) } : null;
  return { comparison, divergence };
}
