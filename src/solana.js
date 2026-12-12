import { analyzeSolWindow, formatSolAlert } from './solana-alerts.js';
import { buildSolChartUrl } from './solana-chart.js';
import { fetchSolCandles } from './solana-feed.js';

// Give the exchanges one minute to finalize the :15 and :45 candles.
export const SOLANA_CRON_EXPRESSION = '16,46 * * * *';
const MINUTE = 60_000;
const QUARTER = 15 * MINUTE;
const SLOT = 30 * MINUTE;
const WEEK = 7 * 24 * 60 * MINUTE;

function coversRange(candles, first, last, interval) {
  const expected = (last - first) / interval + 1;
  return candles.at(-1)?.time === last && candles.at(-expected)?.time === first;
}

async function loadHistory(provider, minutes, from, until, previous) {
  // Never sum a partial block or shift its boundaries to compensate for a gap.
  if (!coversRange(minutes, from + MINUTE, until, MINUTE)) {
    const history = await fetchSolCandles(provider, 15, until, WEEK / QUARTER + 1);
    if (!coversRange(history, until - 60 * MINUTE, until, QUARTER)) {
      throw new Error(provider + ' missing recent SOL 15m candles, last close ' + history.at(-1)?.time);
    }
    return history;
  }
  // Only warm up on start, a gap or a venue change. The 1m response also
  // supplies the chart, new 15m turnover and all future daily/weekly baselines.
  const cached = previous?.provider === provider && previous.until === from;
  const history = cached
    ? previous.history.filter(candle => candle.time >= until - WEEK)
    : await fetchSolCandles(provider, 15, from, (WEEK - (until - from)) / QUARTER + 1);
  if (history.at(-1)?.time !== from) throw new Error(provider + ' stale SOL 15m history');
  for (let i = minutes.length - (until - from) / MINUTE; i < minutes.length; i += 15) {
    const block = minutes.slice(i, i + 15);
    const { time, close } = block.at(-1);
    history.push({ time, close, turnover: block.reduce((sum, candle) => sum + candle.turnover, 0) });
  }
  return history;
}

async function loadWindow(provider, from, until, previous) {
  const count = (until - from) / MINUTE + 60;
  const minutes = await fetchSolCandles(provider, 1, until, count);
  const complete = coversRange(minutes, from - 59 * MINUTE, until, MINUTE);
  if (!complete && provider === 'bybit') throw new Error('Missing or stale Bybit SOL 1m candles');
  const history = await loadHistory(provider, minutes, from, until, previous);
  if (complete) return { provider, minutes, history };

  console.warn('Sparse Kraken SOL minute data', {
    expected: count, received: minutes.length, lastClose: minutes.at(-1)?.time, until
  });
  // A native quarter close also gives the price at that exact minute.
  const closes = new Map(minutes.map(c => [c.time, c]));
  for (const { time, close } of history) {
    if (time > from - 60 * MINUTE) closes.set(time, { time, close });
  }
  return { provider, minutes: [...closes.values()].sort((a, b) => a.time - b.time), history };
}

async function loadSolWindow(from, until, previous) {
  // Avoid retrying a blocked exchange on every poll. Try Bybit again every six hours.
  const bucket = time => Math.floor(time / (6 * 60 * MINUTE));
  const preferKraken = previous?.provider === 'kraken' && bucket(previous.until) === bucket(until);
  const [first, second] = preferKraken ? ['kraken', 'bybit'] : ['bybit', 'kraken'];
  try {
    return await loadWindow(first, from, until, previous);
  } catch (error) {
    console.warn('SOL exchange unavailable', { provider: first, fallback: second, reason: error.message });
    return loadWindow(second, from, until, previous);
  }
}

export async function runSolanaAlerts(env, scheduledTime, publish) {
  if (!env.SOLANA_CHANNEL_ID || !env.DRAFTS || !env.TELEGRAM_BOT_TOKEN) {
    throw new Error('Missing SOL channel, Telegram token or KV');
  }
  const key = 'solana:v1:' + env.SOLANA_CHANNEL_ID;
  const until = Math.floor(scheduledTime / QUARTER) * QUARTER;
  const previous = JSON.parse(await env.DRAFTS.get(key) || 'null');
  if (previous?.until >= until) return;

  // Recover one missed run. Don't send a backlog of old alerts after a long outage.
  const from = previous?.until === until - 2 * SLOT ? previous.until : until - SLOT;
  const { provider, minutes, history } = await loadSolWindow(from, until, previous);
  if (previous && previous.until !== from) {
    // Unknown time during an outage cannot count towards the quiet period.
    for (const active of Object.values(previous.levels)) {
      if (active.quietSince) delete active.quietSince;
    }
  }
  const { alert, levels } = analyzeSolWindow(minutes, history, from, previous?.levels);
  let confirmed = true;
  if (alert) {
    const post = formatSolAlert(alert, provider);
    confirmed = await publish(env.SOLANA_CHANNEL_ID, post, buildSolChartUrl(history, provider));
  }
  await env.DRAFTS.put(key, JSON.stringify({ until, provider, levels, history }), { expirationTtl: 86400 });
  if (!confirmed) throw new Error('Unknown SOL delivery status, suppressing duplicate');
  console.info('SOL check completed', { until, provider, published: Boolean(alert) });
}
