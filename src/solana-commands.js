import { buildSolSample } from './solana.js';

const PREVIEW = '/sol_preview';
const TEST = '/sol_test';
const encoder = new TextEncoder();
const webhookScope = encoder.encode('ai-gaming-news-bot:telegram-webhook:v1');

async function webhookKey(token) {
  return crypto.subtle.importKey('raw', encoder.encode(token), { name: 'HMAC', hash: 'SHA-256' },
    false, ['sign', 'verify']);
}

// Telegram only accepts letters, digits, '_' and '-' in secret_token.
// The bot token itself must never appear in webhook headers, logs or KV.
export async function solWebhookSecret(token) {
  const mac = await crypto.subtle.sign('HMAC', await webhookKey(token), webhookScope);
  return Array.from(new Uint8Array(mac), b => b.toString(16).padStart(2, '0')).join('');
}

async function trustedTelegram(request, token) {
  const header = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
  if (!header || !/^[0-9a-f]{64}$/.test(header)) return false;
  const signature = Uint8Array.from(header.match(/../g), hex => parseInt(hex, 16));
  return crypto.subtle.verify('HMAC', await webhookKey(token), signature, webhookScope);
}

async function sendSample(env, chatId, publish) {
  const { post, chartUrl, provider, until } = await buildSolSample(env);
  const result = await publish(env, chatId, post, chartUrl, { disable_notification: true });
  if (!result) throw new Error('Unconfirmed Telegram delivery');
  if (chatId === env.SOLANA_CHANNEL_ID) {
    console.info('SOL channel test delivered', { provider, until, mode: result.mode, messageId: result.messageId });
  }
  return result;
}

export async function handleSolCommand(request, env, update, { call, reply, publish }) {
  const message = update?.message;
  const command = typeof message?.text === 'string' ? message.text.trim() : null;
  if (command !== TEST && command !== PREVIEW) return false;
  const id = message.from?.id;
  if (message.chat?.type !== 'private' || !Number.isSafeInteger(id) || id <= 0 ||
      id !== message.chat.id || message.from.is_bot !== false || !Number.isSafeInteger(update.update_id) ||
      !Number.isSafeInteger(message.message_id) || message.message_id <= 0 ||
      !await trustedTelegram(request, env.TELEGRAM_BOT_TOKEN)) return true;

  const channel = env.SOLANA_CHANNEL_ID;
  let response;
  try {
    if (!channel || !env.DRAFTS) throw new Error('SOL commands not configured');
    const key = 'solana:command:' + update.update_id;
    if (await env.DRAFTS.get(key)) return true;
    const member = await call(env, 'getChatMember', { chat_id: channel, user_id: id });
    const role = member?.result;
    if (!member?.ok || role?.user?.id !== id) throw new Error('Cannot verify SOL channel membership');
    const allowed = role.status === 'creator' ||
      (role.status === 'administrator' && (command === PREVIEW || role.can_post_messages === true));
    if (!allowed) {
      response = 'Команда доступна администраторам ' + channel +
        (command === TEST ? ' с правом публикации.' : '.');
    } else {
      // Deduplicate Telegram retries separately from the automated alert state.
      await env.DRAFTS.put(key, 'received', { expirationTtl: 86400 });
      const delivery = await sendSample(env, command === TEST ? channel : id, publish);
      if (command === PREVIEW) return true;
      const link = channel.startsWith('@') && delivery.messageId
        ? 'https://t.me/' + channel.slice(1) + '/' + delivery.messageId : channel;
      response = '✅ Тестовый пост опубликован без звука.\n' + link;
    }
  } catch (error) {
    console.warn('SOL command failed', { command, status: error.status });
    response = command === TEST
      ? 'Не удалось подтвердить публикацию. Проверьте канал перед повторной отправкой.'
      : 'Не удалось подготовить предпросмотр. Попробуйте позже.';
  }
  try {
    await reply(env, id, response);
  } catch {
    // A failed private receipt must not make Telegram resubmit a channel post.
    console.warn('SOL private reply failed', { command });
  }
  return true;
}

// Only an operator with write access to this Worker's KV can schedule a release
// check. It applies to a single cron time, a fixed webhook and a fixed channel.
export async function runSolReleaseCheck(env, scheduledTime, { call, publish }) {
  if (!env.DRAFTS || !env.SOLANA_CHANNEL_ID || !env.TELEGRAM_BOT_TOKEN) return;
  const key = 'solana:release-check:' + Math.floor(scheduledTime / 60000) * 60000;
  const channel = await env.DRAFTS.get(key);
  if (!channel || channel !== env.SOLANA_CHANNEL_ID) return;
  await env.DRAFTS.delete(key);
  const info = await call(env, 'getWebhookInfo', {});
  const current = info?.result;
  if (!info?.ok || !env.TELEGRAM_WEBHOOK_URL || current?.url !== env.TELEGRAM_WEBHOOK_URL ||
      current.has_custom_certificate) {
    throw new Error('Unexpected Telegram webhook configuration, leaving it untouched');
  }
  const configured = await call(env, 'setWebhook', {
    url: current.url, max_connections: current.max_connections, allowed_updates: current.allowed_updates,
    drop_pending_updates: false, secret_token: await solWebhookSecret(env.TELEGRAM_BOT_TOKEN)
  });
  if (!configured?.ok || !configured.result) throw new Error('Telegram webhook setup failed');
  console.info('SOL webhook authentication configured');
  await sendSample(env, channel, publish);
}
