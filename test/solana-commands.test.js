import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { solWebhookSecret } from '../src/solana-commands.js';

const CHANNEL = '@solanachanges';
const USER = 123456789;
const TOKEN = '123456:offline';
const STATE_KEY = 'solana:v1:' + CHANNEL;
const END = Date.parse('2026-12-10T12:15:00Z');

async function harness(t, member = { status: 'creator' }) {
  const secret = await solWebhookSecret(TOKEN);
  t.mock.method(Date, 'now', () => END + 60_000);
  t.mock.method(console, 'info', () => {});
  t.mock.method(console, 'warn', () => {});
  const history = Array.from({ length: 673 }, (_, i) => ({
    time: END - (672 - i) * 15 * 60_000, close: 100 + i / 100, turnover: 20_000
  }));
  const comparison = { sol: 0.91, btc: { day: 0.5, correlation: 0.87 }, eth: { day: 0.22, correlation: 0.93 } };
  const snapshot = JSON.stringify({ provider: 'bybit', until: END, history, comparison, levels: { volume: 5 } });
  const kv = new Map([[STATE_KEY, snapshot]]);
  const reads = [];
  const writes = [];
  const calls = [];
  const env = {
    TELEGRAM_BOT_TOKEN: TOKEN, SOLANA_CHANNEL_ID: CHANNEL,
    CHANNEL_ID: '@BroNewsWorld', FINANCE_CHANNEL_ID: '@BroProNews',
    DRAFTS: {
      async get(key) { reads.push(key); return kv.get(key) ?? null; },
      async put(key, value) { writes.push(key); kv.set(key, value); }
    }
  };
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    const method = url.pathname.split('/').at(-1);
    calls.push({ method, ...JSON.parse(init?.body || '{}') });
    assert.equal(url.origin, 'https://api.telegram.org');
    if (method === 'getChatMember') {
      if (typeof member === 'function') return member();
      return Response.json({ ok: true, result: { user: { id: USER }, ...member } });
    }
    return Response.json({ ok: true, result: { message_id: calls.length } });
  });
  t.after(() => {
    assert.ok(!writes.includes(STATE_KEY), 'Manual samples must not change alert state');
    assert.equal(kv.get(STATE_KEY), snapshot);
    for (const call of calls) {
      assert.ok(['getChatMember', 'sendPhoto', 'sendMessage'].includes(call.method));
      assert.ok([CHANNEL, USER].includes(call.chat_id), 'Unexpected destination');
      if (call.method === 'getChatMember') {
        assert.equal(call.chat_id, CHANNEL);
        assert.equal(call.user_id, USER);
      }
    }
  });
  async function send(text, { header = secret, id = 42, ...message } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (header !== null) headers['X-Telegram-Bot-Api-Secret-Token'] = header;
    return worker.fetch(new Request('https://worker.test/telegram/webhook', {
      method: 'POST', headers,
      body: JSON.stringify({
        update_id: id,
        message: {
          message_id: 7, text, chat: { id: USER, type: 'private' },
          from: { id: USER, is_bot: false }, ...message
        }
      })
    }), env);
  }
  return { send, calls, reads, posts: () => calls.filter(c => c.method !== 'getChatMember') };
}

function assertSample(photo, destination) {
  assert.equal(photo.method, 'sendPhoto');
  assert.equal(photo.chat_id, destination);
  assert.match(photo.caption, /^🧪 Тест · Solana \(SOL\)/);
  assert.match(photo.caption, /12:15 UTC · 106,72 USDT/);
  assert.match(photo.caption, /SOL и BTC 0,87 • SOL и ETH 0,93/);
  assert.match(photo.caption, /SOL опережает BTC на 0,41 п\. п\./);
  assert.equal(new URL(photo.photo).hostname, 'quickchart.io');
  assert.equal(new URL(photo.caption_entities[1].url).searchParams.get('symbol'), 'BYBIT:SOLUSDT');
}

test('/sol_preview gives a private chart even to an admin without publishing rights', async t => {
  const h = await harness(t, { status: 'administrator', can_post_messages: false });
  assert.ok((await h.send('/sol_preview')).ok);
  assert.equal(h.calls[0].method, 'getChatMember');
  assert.equal(h.posts().length, 1);
  assertSample(h.posts()[0], USER);
});

for (const member of [{ status: 'creator' }, { status: 'administrator', can_post_messages: true }]) {
  test('/sol_test publishes one silent sample and confirms privately for ' + member.status, async t => {
    const h = await harness(t, member);
    assert.ok((await h.send('/sol_test')).ok);
    assert.equal(h.calls[0].method, 'getChatMember');
    const posts = h.posts();
    assert.equal(posts.length, 2);
    assertSample(posts[0], CHANNEL);
    assert.equal(posts[0].disable_notification, true);
    assert.equal(posts[1].method, 'sendMessage');
    assert.equal(posts[1].chat_id, USER);
    assert.match(posts[1].text, /https:\/\/t\.me\/solanachanges\/2/);
    await h.send('/sol_test');
    assert.deepEqual(h.posts(), posts);
  });
}

test('unsigned SOL commands and invalid Telegram identities make no Telegram calls', async t => {
  const h = await harness(t);
  const invalid = [
    { header: null }, { header: 'wrong-secret' }, { header: await solWebhookSecret('another-token') },
    { chat: { id: USER, type: 'group' } },
    { from: { id: USER + 1, is_bot: false } }, { from: { id: USER, is_bot: true } },
    { from: null }, { from: { id: USER } }, { message_id: undefined }, { message_id: 0 }, { id: null }
  ];
  for (const command of ['/sol_preview', '/sol_test']) {
    for (const overrides of invalid) {
      await h.send(command, overrides);
      assert.equal(h.calls.length, 0, command + ' with invalid ' + Object.keys(overrides).join(', '));
    }
  }
  assert.ok(!h.reads.includes(STATE_KEY));
});

for (const [label, member] of [
  ['ordinary member', { status: 'member' }],
  ['wrong user', { status: 'creator', user: { id: USER + 1 } }],
  ['Telegram HTTP error', () => new Response(null, { status: 503 })],
  ['Telegram API error', () => Response.json({ ok: false, result: { status: 'creator', user: { id: USER } } })],
  ['network error', () => { throw new Error('Offline'); }]
]) {
  test('SOL commands fail closed when checking membership returns ' + label, async t => {
    const h = await harness(t, member);
    await h.send('/sol_preview');
    await h.send('/sol_test', { id: 43, message_id: 8 });
    assert.equal(h.calls.filter(c => c.method === 'getChatMember').length, 2);
    assert.ok(!h.reads.includes(STATE_KEY));
    assert.ok(h.posts().every(c => c.chat_id === USER && c.method === 'sendMessage'));
  });
}

test('/sol_test requires explicit publishing rights for an administrator', async t => {
  const h = await harness(t, { status: 'administrator', can_post_messages: false });
  await h.send('/sol_test');
  assert.equal(h.calls[0].method, 'getChatMember');
  assert.ok(!h.reads.includes(STATE_KEY));
  assert.ok(h.posts().every(c => c.chat_id === USER && c.method === 'sendMessage'));
});

test('a one-time /start or first command configures the pinned webhook without publishing', async t => {
  const url = 'https://worker.test/telegram/webhook';
  const kv = new Map();
  const key = 'solana:configure-webhook';
  const env = {
    TELEGRAM_BOT_TOKEN: TOKEN, SOLANA_CHANNEL_ID: CHANNEL, TELEGRAM_WEBHOOK_URL: url,
    DRAFTS: { get: key => kv.get(key), delete: key => kv.delete(key) }
  };
  const calls = [];
  let webhook = 'https://other.invalid';
  t.mock.method(console, 'info', () => {});
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const method = new URL(input).pathname.split('/').at(-1);
    calls.push(method);
    const params = JSON.parse(init.body);
    if (method === 'getWebhookInfo') {
      return Response.json({ ok: true, result: { url: webhook, max_connections: 20, allowed_updates: ['message'] } });
    }
    if (method === 'setWebhook') {
      assert.deepEqual(params, {
        url, secret_token: await solWebhookSecret(TOKEN), max_connections: 20,
        allowed_updates: ['message'], drop_pending_updates: false
      });
    } else {
      assert.equal(method, 'sendMessage');
      assert.equal(params.chat_id, USER);
    }
    return Response.json({ ok: true, result: true });
  });
  const send = text => worker.fetch(new Request(url, { method: 'POST', body: JSON.stringify({
    update_id: 33, message: { text, message_id: 9, chat: { id: USER, type: 'private' }, from: { id: USER, is_bot: false } }
  }) }), env);
  await send('/sol_test');
  assert.deepEqual(calls, []);
  kv.set(key, CHANNEL);
  await assert.rejects(send('/sol_test'), /Unexpected Telegram webhook/);
  webhook = url;
  assert.equal((await send('/sol_test')).status, 503);
  assert.equal(kv.has(key), false);
  assert.deepEqual(calls, ['getWebhookInfo','getWebhookInfo','setWebhook']);
  kv.set(key, CHANNEL);
  assert.equal((await send('/start')).status, 200);
  assert.deepEqual(calls.slice(3), ['getWebhookInfo','setWebhook','sendMessage']);
});
