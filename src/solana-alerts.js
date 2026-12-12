const MINUTE = 60_000;
const QUARTER = 15 * MINUTE;
const DAY = 24 * 60 * MINUTE;
const PRICE_RULES = [
  { minutes: 60, label: 'за час', threshold: 2.5, strong: 5, reset: 1.5 },
  { minutes: 1440, label: 'за сутки', threshold: 5, reset: 3 },
  { minutes: 5, label: 'за 5 мин', threshold: 2, reset: 1 }
];

function change(price, reference) {
  if (!Number.isFinite(reference) || reference <= 0) return null;
  // Avoid losing e.g. an exact 2.5% move to floating point arithmetic.
  return Number(((price / reference - 1) * 100).toFixed(8));
}

function checkPrice(rule, candle, reference, levels, events) {
  const delta = change(candle.close, reference);
  const magnitude = Math.abs(delta);
  const active = levels[rule.minutes];
  if (magnitude < rule.reset) {
    if (active) {
      active.quietSince ??= candle.time;
      if (candle.time - active.quietSince >= QUARTER) delete levels[rule.minutes];
    }
    return;
  }
  if (active) delete active.quietSince;
  if (magnitude < rule.threshold) return;

  const direction = Math.sign(delta);
  const level = rule.strong && magnitude >= rule.strong ? rule.strong : rule.threshold;
  const key = rule.minutes + ':' + direction;
  if (!active || active.direction !== direction || level > active.level) {
    levels[rule.minutes] = { direction, level };
  } else if (!events.has(key)) {
    return;
  }
  // Keep the peak of each newly triggered move, even if it reversed before polling.
  if (!events.has(key) || magnitude > Math.abs(events.get(key).delta)) {
    events.set(key, { rule, delta, reference, close: candle.close, time: candle.time });
  }
}

function measureVolume(candle, quarters) {
  const amounts = [];
  for (let i = 1; i <= 96; i++) {
    const previous = quarters.get(candle.time - i * QUARTER);
    if (!previous) return null;
    amounts.push(previous.turnover);
  }
  amounts.sort((a, b) => a - b);
  const median = (amounts[47] + amounts[48]) / 2;
  if (!median) return null;
  const ratio = Number((candle.turnover / median).toFixed(8));
  const delta = change(candle.close, quarters.get(candle.time - QUARTER).close);
  const level = ratio >= 10 ? 10 : ratio >= 5 ? 5 : ratio >= 3 && Math.abs(delta) >= 1 ? 3 : 0;
  return { ...candle, ratio, delta, median, level };
}

// Compare exact close times only. Sparse minute data may still contain useful
// price moves, even when a missing quarter prevents a volume comparison.
export function analyzeSolWindow(minutes, history, from, previousLevels = {}) {
  const levels = structuredClone(previousLevels);
  const events = new Map();
  const quarters = new Map(history.map(candle => [candle.time, candle]));
  const prices = new Map(minutes.map(candle => [candle.time, candle.close]));
  let volumeAlert = null;
  let volume = null;
  let lastTime = from;
  for (const candle of minutes) {
    if (candle.time <= from) continue;
    for (const rule of PRICE_RULES) {
      const base = candle.time - rule.minutes * MINUTE;
      if (rule.minutes === 1440 && candle.time % QUARTER) continue;
      const reference = rule.minutes === 1440 ? quarters.get(base)?.close : prices.get(base);
      if ((!reference || (rule.minutes !== 1440 && candle.time - lastTime > MINUTE)) && levels[rule.minutes]) {
        delete levels[rule.minutes].quietSince;
      }
      if (!reference) continue;
      checkPrice(rule, candle, reference, levels, events);
    }
    lastTime = candle.time;
    if (candle.time % QUARTER || !quarters.has(candle.time)) continue;
    volume = measureVolume(quarters.get(candle.time), quarters);
    if (!volume) continue;
    if (volume.ratio < 2) delete levels.volume;
    if (volume.level > (levels.volume || 0)) {
      levels.volume = volume.level;
      if (!volumeAlert || volume.ratio > volumeAlert.ratio) volumeAlert = volume;
    } else if (volumeAlert && volume.ratio > volumeAlert.ratio && volume.level) {
      volumeAlert = volume;
    }
  }
  if (!events.size && !volumeAlert) return { levels, alert: null };

  const { time, close } = minutes.at(-1);
  const week = quarters.get(time - 7 * DAY);
  const moves = [...events.values()].sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  return {
    levels,
    alert: {
      moves, volume: volumeAlert || volume, time, close,
      quarter: change(close, prices.get(time - QUARTER)),
      hour: change(close, prices.get(time - 60 * MINUTE)),
      day: change(close, quarters.get(time - DAY)?.close),
      week: week ? change(close, week.close) : null
    }
  };
}

const price = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const amount = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const percent = value => Math.abs(value) < 0.005 ? '0,00%' : (value > 0 ? '+' : '') + price.format(value) + '%';
const clock = time => new Date(time).toISOString().slice(11, 16) + ' UTC';

export function formatSolAlert(alert, provider) {
  const bybit = provider === 'bybit';
  const unit = bybit ? 'USDT' : 'USD';
  const venue = bybit ? 'Bybit' : 'Kraken';
  const { moves, volume } = alert;
  const [main, ...others] = moves;
  const lines = [];
  if (main) {
    const icon = main.delta >= 5 ? '🚀' : main.delta <= -5 ? '🔻' : main.delta > 0 ? '🟢' : '🔴';
    lines.push(icon + ' SOL ' + percent(main.delta) + ' ' + main.rule.label,
      clock(main.time) + ' · ' + price.format(main.reference) + ' → ' + price.format(main.close) + ' ' + unit);
    for (const move of others) {
      lines.push(clock(move.time) + ' · ' + percent(move.delta) + ' ' + move.rule.label);
    }
  }
  if (volume) {
    const icon = volume.level >= 10 ? '🚨' : volume.level ? '🔥' : '📊';
    if (main) lines.push('');
    lines.push(icon + (main ? ' ' : ' SOL · ') + 'Оборот за 15 мин ×' + price.format(volume.ratio),
      amount.format(volume.turnover) + ' ' + unit + ' · обычно ' + amount.format(volume.median) + ' ' + unit,
      clock(volume.time - QUARTER).slice(0, 5) + '–' + clock(volume.time) + ' · цена SOL ' + percent(volume.delta));
  }
  const summary = [['15 мин', alert.quarter], ['1 ч', alert.hour], ['24 ч', alert.day], ['7 дн.', alert.week]]
    .filter(([, value]) => Number.isFinite(value))
    .map(([label, value]) => label + ' ' + percent(value));
  const link = 'Открыть график';
  lines.push('', '💰 На ' + clock(alert.time) + ' · ' + price.format(alert.close) + ' ' + unit,
    summary.join(' • '), '', venue + ' Spot · SOL/' + unit + ' · ' + link);
  const text = lines.join('\n');
  const url = 'https://www.tradingview.com/chart/?symbol=' + venue.toUpperCase() + '%3ASOL' + unit;
  return { text, entities: [
    { type: 'bold', offset: 0, length: lines[0].length },
    { type: 'text_link', offset: text.length - link.length, length: link.length, url }
  ] };
}
