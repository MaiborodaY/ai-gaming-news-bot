import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.js';
import { SOLANA_CRON_EXPRESSION } from '../src/solana.js';

const START = Date.parse('2026-12-10T12:15:00Z');
const MINUTE = 60_000;

function harness(t, { close = () => 100, turnover = () => 100, telegram } = {}) {
  const kv = new Map();
  const trades = [];
  const posts = [];
  const failures = new Set();
  let now;
  const env = {
    TELEGRAM_BOT_TOKEN: 'offline', CHANNEL_ID: '@BroNewsWorld', FINANCE_CHANNEL_ID: '@BroProNews',
    SOLANA_CHANNEL_ID: '@solanachanges',
    DRAFTS: {
      async get(key) { return kv.get(key) ?? null; },
      async put(key, value) { kv.set(key, value); }
    }
  };
  t.mock.method(console, 'info', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    if (url.hostname === 'api.telegram.org') {
      const post = { method: url.pathname.split('/').at(-1), ...JSON.parse(init.body) };
      posts.push(post);
      return telegram ? telegram(post) : Response.json({ ok: true, result: { message_id: posts.length } });
    }
    if (url.hostname === 'quickchart.io') return new Response(null, { status: 503 });
    const bybit = url.hostname === 'api.bybit.com';
    const provider = bybit ? 'bybit' : 'kraken';
    if (!bybit) assert.equal(url.hostname, 'api.kraken.com');
    const params = url.searchParams;
    const step = Number(params.get('interval'));
    trades.push(provider + ':' + step);
    if (failures.has(provider)) return new Response(null, { status: 403 });
    const count = bybit ? Number(params.get('limit')) : 720;
    const last = bybit ? Number(params.get('end')) + 1 : Math.floor(now / (step * MINUTE)) * step * MINUTE + step * MINUTE;
    const first = last - count * step * MINUTE;
    const list = [];
    for (let i = 0; i < count; i++) {
      const open = first + i * step * MINUTE;
      const m = (open - START) / MINUTE + step;
      if (failures.has(provider + ':gap') && m === -8) continue;
      if (failures.has(provider + ':stale') && m >= 0) continue;
      if (failures.has(provider + ':quarter-gap') && step === 15 && m === -435) continue;
      const price = close(m, provider);
      const sum = turnover(m, provider) * step;
      list.push(bybit ? [String(open), price, price, price, price, sum / price, sum]
        : [open / 1000, price, price, price, price, price, sum / price, 1]);
    }
    return Response.json(bybit ? { retCode: 0, result: { list: list.reverse() } }
      : { error: [], result: { SOLUSD: list } });
  });
  async function run(offset = 0) {
    const tasks = [];
    const event = { cron: SOLANA_CRON_EXPRESSION, scheduledTime: START + (offset + 1) * MINUTE };
    now = event.scheduledTime;
    await worker.scheduled(event, env, { waitUntil(task) { tasks.push(task); } });
    assert.equal(tasks.length, 1);
    await Promise.all(tasks);
  }
  return { env, run, kv, trades, posts, failures, state: () => JSON.parse(kv.values().next().value) };
}

test('48 SOL checks need one initial history request plus one request per half hour and no quiet posts', async t => {
  const config = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.equal(SOLANA_CRON_EXPRESSION, '16,46 * * * *');
  assert.ok(config.includes('"' + SOLANA_CRON_EXPRESSION + '"'));
  assert.match(config, /SOLANA_CHANNEL_ID = "@solanachanges"/);
  const h = harness(t);
  for (let i = 0; i < 48; i++) await h.run(i * 30);
  assert.equal(h.trades.length, 49);
  assert.equal(h.trades.filter(name => name === 'bybit:15').length, 1);
  assert.equal(h.posts.length, 0);
  assert.deepEqual([...h.kv.keys()], ['solana:v1:@solanachanges']);
  const { history, until } = h.state();
  assert.equal(history.length, 673);
  assert.equal(history[0].time, until - 7 * 86400000);
  assert.equal(history.at(-1).time, until);
});

test('one SOL photo for a price/volume spike and recovery, repeat and older invocations do nothing', async t => {
  const h = harness(t, {
    close: m => m === -15 ? 106 : 100,
    turnover: m => m > -30 && m <= -15 ? 1200 : 100
  });
  await h.run();
  await h.run();
  await h.run(-30);
  assert.equal(h.trades.length, 2);
  assert.equal(h.posts.length, 1);
  const post = h.posts[0];
  assert.equal(post.chat_id, '@solanachanges');
  assert.equal(post.method, 'sendPhoto');
  assert.match(post.caption, /12:00 UTC · 100,00 → 106,00 USDT/);
  assert.match(post.caption, /Оборот за 15 мин ×12,00/);
  assert.match(post.caption, /12:15 UTC · 100,00 USDT/);
  assert.equal(new URL(post.photo).hostname, 'quickchart.io');
  assert.equal(new URL(post.caption_entities[1].url).searchParams.get('symbol'), 'BYBIT:SOLUSDT');
});

test('a provider switch rebuilds the baseline, without confusing different exchanges or reusing their turnover', async t => {
  const h = harness(t, {
    close: (m, provider) => provider === 'bybit' ? 100 : 109,
    turnover: (m, provider) => provider === 'bybit' ? 100 : m > 45 ? 50000 : 10000
  });
  await h.run();
  h.failures.add('bybit');
  await h.run(30);
  assert.equal(h.state().provider, 'kraken');
  assert.equal(h.posts.length, 0);
  await h.run(60);
  assert.equal(h.posts.length, 1);
  assert.match(h.posts[0].caption, /SOL · Оборот за 15 мин ×5,00/);
  assert.match(h.posts[0].caption, /Kraken Spot/);
  assert.equal(h.trades.filter(name => name === 'kraken:15').length, 1);
  h.failures.clear();
  await h.run(90);
  assert.equal(h.state().provider, 'kraken');
  await h.run(360);
  assert.equal(h.state().provider, 'bybit');
  assert.equal(h.posts.length, 1);
});

test('a Bybit 403 and a gap in Kraken minutes recover using real 15m closes and native turnover', async t => {
  const h = harness(t, {
    close: m => m === -12 ? 103 : 100,
    turnover: m => m === 0 ? 12000 : 100
  });
  h.failures.add('bybit');
  h.failures.add('kraken:gap');
  await h.run();
  assert.deepEqual(h.trades, ['bybit:1', 'kraken:1', 'kraken:15']);
  assert.equal(h.state().history.at(-1).turnover, 180000);
  assert.equal(h.posts.length, 1);
  assert.match(h.posts[0].caption, /12:03 UTC · 100,00 → 103,00 USD/);
  assert.match(h.posts[0].caption, /Оборот за 15 мин ×120,00/);
  assert.doesNotMatch(h.posts[0].caption, /NaN|undefined/);
  const chart = JSON.parse(new URL(h.posts[0].photo).searchParams.get('c'));
  assert.equal(chart.data.datasets[1].data.at(-1), 180);
  await h.run(30);
  assert.equal(h.trades.at(-1), 'kraken:1');
  assert.equal(h.trades.filter(name => name === 'bybit:1').length, 1);
});

test('a missing baseline quarter skips volume without blocking a valid price alert', async t => {
  const h = harness(t, { close: m => m === -10 ? 103 : 100, turnover: m => m > -15 ? 5000 : 100 });
  h.failures.add('bybit:quarter-gap');
  await h.run();
  assert.equal(h.posts.length, 1);
  assert.match(h.posts[0].caption, /\+3,00%/);
  assert.doesNotMatch(h.posts[0].caption, /Оборот|NaN/);
});

test('stale minute and 15m responses cannot publish an alert or advance the checkpoint', async t => {
  const h = harness(t, { close: m => m === -10 ? 103 : 100 });
  h.failures.add('bybit');
  h.failures.add('kraken:stale');
  await assert.rejects(h.run(), /missing recent SOL/);
  assert.equal(h.kv.size, 0);
  assert.equal(h.posts.length, 0);
});

test('gaps and failures on both exchanges preserve state, then a short missed spike is recovered', async t => {
  const h = harness(t, { close: m => m === 4 ? 97 : 100 });
  await h.run();
  const before = h.state();
  h.failures.add('bybit:gap');
  h.failures.add('kraken');
  await assert.rejects(h.run(30), /HTTP 403/);
  assert.deepEqual(h.state(), before);
  assert.equal(h.posts.length, 0);
  h.failures.clear();
  await h.run(60);
  assert.equal(h.posts.length, 1);
  assert.match(h.posts[0].caption, /12:19 UTC/);
});

test('a long outage does not repeat an active daily level or send a backlog', async t => {
  const h = harness(t, { close: m => m < -600 ? 90 : m === 10 ? 120 : 100 });
  await h.run();
  await h.run(120);
  assert.equal(h.posts.length, 1);
  assert.match(h.posts[0].caption, /за сутки/);
});

test('a rejected chart falls back to a complete Telegram message with entities in the SOL channel', async t => {
  const h = harness(t, {
    close: m => m < 0 ? 100 : 97,
    telegram: post => post.method === 'sendPhoto' ? new Response(null, { status: 400 }) : Response.json({ ok: true })
  });
  await h.run();
  assert.deepEqual(h.posts.map(post => post.method), ['sendPhoto', 'sendMessage']);
  assert.equal(h.posts[1].text, h.posts[0].caption);
  assert.equal(h.posts[1].chat_id, '@solanachanges');
  assert.deepEqual(h.posts[1].entities, h.posts[0].caption_entities);
});

test('an ambiguous Telegram response suppresses retransmission, an explicit failure does not consume the slot', async t => {
  let forbidden = true;
  const h = harness(t, {
    close: m => m === -23 ? 110 : 100,
    telegram: () => {
      if (forbidden) return new Response(null, { status: 403 });
      throw new Error('Connection lost');
    }
  });
  await assert.rejects(h.run(), /403/);
  assert.equal(h.kv.size, 0);
  forbidden = false;
  await assert.rejects(h.run(), /Unknown SOL delivery/);
  await h.run();
  assert.equal(h.posts.length, 2);
  assert.ok(h.posts.every(post => post.method === 'sendPhoto'));
});

test('no SOL channel is a configuration error and never routes an alert to existing channels', async t => {
  const h = harness(t);
  delete h.env.SOLANA_CHANNEL_ID;
  await assert.rejects(h.run(), /Missing SOL/);
  assert.equal(h.posts.length + h.trades.length + h.kv.size, 0);
});
