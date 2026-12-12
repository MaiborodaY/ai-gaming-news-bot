const HOUR = 60 * 60_000;
const WEEK_HOURS = 7 * 24;

function centeredReturns(candles, until) {
  if (!Array.isArray(candles)) return null;
  const prices = new Map(candles.map(candle => [candle?.time, candle?.close]));
  const returns = [];
  let previous;
  for (let i = WEEK_HOURS; i >= 0; i--) {
    const price = prices.get(until - i * HOUR);
    if (!Number.isFinite(price) || price <= 0) return null;
    if (i < WEEK_HOURS) returns.push(price / previous - 1);
    previous = price;
  }

  // Compounding a constant return can leave a few bits of roundoff in price ratios.
  const low = Math.min(...returns);
  const high = Math.max(...returns);
  if (high - low <= 16 * Number.EPSILON * Math.max(1, high)) return null;
  const mean = returns.reduce((sum, value) => sum + value, 0) / WEEK_HOURS;
  return returns.map(value => value - mean);
}

export function weeklyCorrelation(sol, other, until) {
  if (!Number.isSafeInteger(until)) return null;
  const x = centeredReturns(sol, until);
  const y = centeredReturns(other, until);
  if (!x || !y) return null;

  const dot = x.reduce((sum, value, i) => sum + value * y[i], 0);
  const correlation = dot / (Math.hypot(...x) * Math.hypot(...y));
  return Number.isFinite(correlation) ? Math.max(-1, Math.min(1, correlation)) : null;
}
