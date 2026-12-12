import { analyzeSolWindow, formatSolAlert } from './solana-alerts.js';
import { buildSolChartUrl } from './solana-chart.js';
import { fetchSolCandles } from './solana-feed.js';

// Give the exchanges one minute to finalize the :00 and :30 candles.
export const SOLANA_CRON_EXPRESSION = '1,31 * * * *';
const MINUTE = 60_000;
const QUARTER = 15 * MINUTE;
const SLOT = 30 * MINUTE;
const WEEK = 7 * 24 * 60 * MINUTE;

function requireRange(candles, first, last, interval) {
  const expected = (last - first) / interval + 1;
  if (candles.length < expected || candles.at(-1)?.time !== last ||
      candles.at(-expected)?.time !== first) {
    throw new Error('Missing or stale SOL candles');
  }
}

async function loadWindow(provider, from, until, previous) {
  const minutes = await fetchSolCandles(provider, 1, until, 180);
  requireRange(minutes, from + MINUTE - 60 * MINUTE, until, MINUTE);
  // Only warm up on start, a gap or a venue change. The 1m response also
  // supplies the chart, new 15m turnover and all future daily/weekly baselines.
  const cached = previous?.provider === provider && previous.until === from;
  const history = cached
    ? previous.history.filter(candle => candle.time >= until - WEEK)
    : await fetchSolCandles(provider, 15, from, (WEEK - (until - from)) / QUARTER + 1);
  requireRange(history, from - 95 * QUARTER, from, QUARTER);
  for (let i = minutes.length - (until - from) / MINUTE; i < minutes.length; i += 15) {
    const block = minutes.slice(i, i + 15);
    const { time, close } = block.at(-1);
    history.push({ time, close, turnover: block.reduce((sum, candle) => sum + candle.turnover, 0) });
  }
  return { provider, minutes, history };
}

async function loadSolWindow(from, until, previous) {
  try {
    return await loadWindow('bybit', from, until, previous);
  } catch (error) {
    console.warn('Bybit SOL unavailable, using Kraken', { reason: error.message });
    return loadWindow('kraken', from, until, previous);
  }
}

export async function runSolanaAlerts(env, scheduledTime, publish) {
  if (!env.SOLANA_CHANNEL_ID || !env.DRAFTS || !env.TELEGRAM_BOT_TOKEN) {
    throw new Error('Missing SOL channel, Telegram token or KV');
  }
  const key = 'solana:v1:' + env.SOLANA_CHANNEL_ID;
  const until = Math.floor(scheduledTime / SLOT) * SLOT;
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
    confirmed = await publish(env.SOLANA_CHANNEL_ID, post, buildSolChartUrl(minutes, provider));
  }
  await env.DRAFTS.put(key, JSON.stringify({ until, provider, levels, history }), { expirationTtl: 86400 });
  if (!confirmed) throw new Error('Unknown SOL delivery status, suppressing duplicate');
  console.info('SOL check completed', { until, provider, published: Boolean(alert) });
}
