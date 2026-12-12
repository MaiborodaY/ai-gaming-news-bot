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
    if (!Number.isFinite(previous?.turnover) || previous.turnover < 0) return null;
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
  const { time, close } = minutes.at(-1);
  const week = quarters.get(time - 7 * DAY);
  const moves = [...events.values()].sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  const quote = {
    moves, volume: volumeAlert || volume, time, close,
    quarter: change(close, prices.get(time - QUARTER)),
    hour: change(close, prices.get(time - 60 * MINUTE)),
    day: change(close, quarters.get(time - DAY)?.close),
    week: week ? change(close, week.close) : null
  };
  return { levels, quote, alert: events.size || volumeAlert ? quote : null };
}

const price = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const amount = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const percent = value => Math.abs(value) < 0.005 ? '0,00%' : (value > 0 ? '+' : '') + price.format(value) + '%';
const clock = time => new Date(time).toISOString().slice(11, 16) + ' UTC';
const solUnit = provider => provider === 'bybit' ? 'USDT' : 'USD';

function quoteLines(quote, unit) {
  const summary = [['15 мин', quote.quarter], ['1 ч', quote.hour], ['24 ч', quote.day], ['7 дн.', quote.week]]
    .filter(([, value]) => Number.isFinite(value))
    .map(([label, value]) => label + ' ' + percent(value));
  const lines = ['💰 На ' + clock(quote.time) + ' · ' + price.format(quote.close) + ' ' + unit];
  if (summary.length) lines.push(summary.join(' • '));
  return lines;
}

function comparisonLines(comparison) {
  if (!comparison) return [];
  const { sol, btc, eth } = comparison;
  const pairs = [['BTC', btc], ['ETH', eth]];
  const daily = pairs.filter(([, data]) => Number.isFinite(data?.day));
  const lines = [];
  if (Number.isFinite(sol) && daily.length) {
    lines.push('', '📈 Сравнение за 24 ч', ['SOL ' + percent(sol),
      ...daily.map(([symbol, data]) => symbol + ' ' + percent(data.day))].join(' • '));
    const [benchmark, data] = daily[0];
    const lead = sol - data.day;
    if (Math.abs(lead) >= 0.005) {
      const verb = lead > 0 ? ' опережает ' : ' отстаёт от ';
      lines.push('SOL' + verb + benchmark + ' на ' + price.format(Math.abs(lead)) + ' п. п.');
    }
  }
  const correlations = pairs.filter(([, data]) => Number.isFinite(data?.correlation))
    .map(([symbol, data]) => 'SOL и ' + symbol + ' ' + price.format(Math.abs(data.correlation) < 0.005 ? 0 : data.correlation));
  if (correlations.length) lines.push('', '🔗 Корреляция за 7 дней', correlations.join(' • '));
  return lines;
}

function solPost(lines, provider, comparison) {
  const venue = provider === 'bybit' ? 'Bybit' : 'Kraken';
  const unit = solUnit(provider);
  const link = 'Открыть график';
  lines.push(...comparisonLines(comparison), '', venue + ' Spot · SOL/' + unit + ' · ' + link);
  const text = lines.join('\n');
  const url = 'https://www.tradingview.com/chart/?symbol=' + venue.toUpperCase() + '%3ASOL' + unit;
  return { text, entities: [
    { type: 'bold', offset: 0, length: lines[0].length },
    { type: 'text_link', offset: text.length - link.length, length: link.length, url }
  ] };
}

export function formatSolSample(history, provider, comparison) {
  const unit = solUnit(provider);
  const quarters = new Map(history.map(candle => [candle.time, candle]));
  const current = history.at(-1);
  const delta = period => change(current.close, quarters.get(current.time - period)?.close);
  const lines = ['🧪 Тест · Solana (SOL)', '', ...quoteLines({
    ...current, quarter: delta(QUARTER), hour: delta(60 * MINUTE), day: delta(DAY), week: delta(7 * DAY)
  }, unit)];
  if (Number.isFinite(current.turnover) && current.turnover >= 0) {
    lines.push('', '📊 Оборот за 15 мин · ' + amount.format(current.turnover) + ' ' + unit);
    const volume = measureVolume(current, quarters);
    if (volume) {
      lines.push('Обычно за 15 мин · ' + amount.format(volume.median) + ' ' + unit + ' · сейчас ×' + price.format(volume.ratio));
    }
  }
  return solPost(lines, provider, comparison);
}

export function formatSolAlert(alert, provider, { comparison, divergence } = {}) {
  const unit = solUnit(provider);
  const { moves, volume } = alert;
  const sameHour = divergence && moves.find(m => m.rule.minutes === 60 && m.time === divergence.time);
  const [main, ...others] = moves.filter(move => move !== sameHour);
  const lines = [];
  if (divergence) {
    const { time, sol, bitcoin, ether } = divergence;
    lines.push(sol > 0 ? '⚡ Solana выросла на фоне падения BTC и ETH' : '⚡ Solana упала на фоне роста BTC и ETH',
      'За час к ' + clock(time),
      'SOL ' + percent(sol) + ' • BTC ' + percent(bitcoin) + ' • ETH ' + percent(ether));
    if (sameHour) lines.push('SOL ' + price.format(sameHour.reference) + ' → ' + price.format(sameHour.close) + ' ' + unit);
  }
  if (main) {
    if (divergence) lines.push('');
    const icon = main.delta >= 5 ? '🚀' : main.delta <= -5 ? '🔻' : main.delta > 0 ? '🟢' : '🔴';
    lines.push(icon + ' SOL ' + percent(main.delta) + ' ' + main.rule.label,
      clock(main.time) + ' · ' + price.format(main.reference) + ' → ' + price.format(main.close) + ' ' + unit);
    for (const move of others) {
      lines.push(clock(move.time) + ' · ' + percent(move.delta) + ' ' + move.rule.label);
    }
  }
  if (volume) {
    const icon = volume.level >= 10 ? '🚨' : volume.level ? '🔥' : '📊';
    if (main || divergence) lines.push('');
    lines.push(icon + (main || divergence ? ' ' : ' SOL · ') + 'Оборот за 15 мин ×' + price.format(volume.ratio),
      amount.format(volume.turnover) + ' ' + unit + ' · обычно ' + amount.format(volume.median) + ' ' + unit,
      clock(volume.time - QUARTER).slice(0, 5) + '–' + clock(volume.time) + ' · цена SOL ' + percent(volume.delta));
  }
  lines.push('', ...quoteLines(alert, unit));
  return solPost(lines, provider, comparison);
}
