import { CHANNELS } from './notify.mjs';

/**
 * Telegram, send-only: notifications (notify.mjs) go through your own bot.
 * Each channel (health, sent, replies, failures) can go to its own chat or to a
 * topic of a forum group, use the default chat, or be off.
 *
 * Why send-only for now: sending is one outbound HTTPS call, so the server keeps
 * listening on 127.0.0.1 only and needs no webhook or polling loop. Buttons
 * (approve a draft) and commands need long polling; that comes with the
 * follow-up feature and must use its own bot, because Telegram lets only one
 * process poll a bot token.
 *
 * Security:
 *   - the bot token is sealed in secrets.sqlite (sealed_values "telegram") and
 *     never returned by the API; it is scrubbed from every error message
 *   - messages are plain text (no parse_mode), so text from an email or an
 *     error cannot inject formatting or hidden links
 *   - only the configured chat ids are ever sent to
 *   - Telegram bot chats are not end-to-end encrypted: messages carry account
 *     names, addresses, subjects and error text, never mail bodies
 */

const API = 'https://api.telegram.org';
const TIMEOUT_MS = 10_000;
const MAX_TEXT = 4000; // Telegram's limit is 4096
const TOKEN_RE = /^\d{5,}:[A-Za-z0-9_-]{30,}$/;
const CHAT_RE = /^-?\d{1,20}$/;
const THREAD_RE = /^\d{1,12}$/;
const SEALED_NAME = 'telegram';

export class TelegramError extends Error {}

/**
 * @param {{
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   sealer: ReturnType<typeof import('./crypto.mjs').createSealer>,
 *   fetch?: typeof fetch,
 *   apiBase?: string,
 *   now?: () => Date,
 * }} deps
 */
export function createTelegram({ secrets, sealer, fetch: fetchImpl = fetch, apiBase = API, now = () => new Date() }) {
  let lastSentAt = null;
  let lastError = null;

  /** @returns {{ botToken: string, chatId: string, botUsername?: string, routes?: Record<string, { chatId?: string, threadId?: string, off?: boolean }> } | undefined} */
  function load() {
    const sealed = secrets.sealed.get(SEALED_NAME);
    return sealed ? JSON.parse(sealer.open(sealed)) : undefined;
  }

  const scrub = (text, token) => (token ? String(text).split(token).join('<bot token>') : String(text));

  /** One Bot API call. Throws TelegramError with the token removed from the message. */
  async function call(token, method, body) {
    let res;
    try {
      res = await fetchImpl(`${apiBase}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new TelegramError(`Telegram unreachable: ${scrub(err.message, token)}`);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new TelegramError(`Telegram ${method}: ${scrub(data.description ?? `HTTP ${res.status}`, token)}`);
    return data.result;
  }

  return {
    configured: () => Boolean(load()),

    /** Safe to show in the dashboard: no token. */
    status() {
      const c = load();
      return { configured: Boolean(c), chatId: c?.chatId ?? null, botUsername: c?.botUsername ?? null, routes: c?.routes ?? {}, lastSentAt, lastError };
    },

    /**
     * Save the bot token and chat id. The token is checked with getMe first, so a
     * typo fails here and not silently at the first alert. Omit `botToken` to keep
     * the saved one and change only the chat id.
     */
    /** @param {{ botToken?: string, chatId?: string | number, routes?: Record<string, { chatId?: string | number, threadId?: string | number, off?: boolean }> }} input */
    async save({ botToken, chatId, routes }) {
      const existing = load();
      const token = botToken ? String(botToken).trim() : existing?.botToken;
      if (!token) throw new TelegramError('bot token required (from @BotFather)');
      if (!TOKEN_RE.test(token)) throw new TelegramError('that does not look like a bot token (digits:letters, from @BotFather)');
      const chat = chatId === undefined || chatId === null || chatId === '' ? existing?.chatId ?? '' : String(chatId).trim();
      if (chat && !CHAT_RE.test(chat)) throw new TelegramError('chat id must be a number (use "Find my chat id")');
      const cleanRoutes = routes === undefined ? existing?.routes ?? {} : cleanChannelRoutes(routes);
      const me = await call(token, 'getMe');
      secrets.sealed.set(SEALED_NAME, sealer.seal(JSON.stringify({ botToken: token, chatId: chat, botUsername: me.username ?? null, routes: cleanRoutes })));
      lastError = null;
      return this.status();
    },

    clear() {
      secrets.sealed.remove(SEALED_NAME);
      lastSentAt = null;
      lastError = null;
    },

    /**
     * Chats that recently messaged the bot, to find your chat id without a
     * separate tool: open your bot in Telegram, press Start, then call this.
     * Reads pending updates once (no polling loop, nothing acknowledged).
     */
    async findChats() {
      const c = load();
      if (!c) throw new TelegramError('save the bot token first');
      const updates = await call(c.botToken, 'getUpdates', { timeout: 0, limit: 100, allowed_updates: ['message'] });
      const chats = new Map();
      for (const u of updates ?? []) {
        const m = u.message;
        const chat = m?.chat;
        if (!chat) continue;
        const id = String(chat.id);
        if (chat.type === 'private') chats.set(id, { chatId: id, name: [chat.first_name, chat.last_name].filter(Boolean).join(' '), username: chat.username ?? null, type: 'private' });
        else if (chat.type === 'group' || chat.type === 'supergroup') {
          if (!chats.has(id)) chats.set(id, { chatId: id, name: chat.title ?? '', username: chat.username ?? null, type: chat.type });
          // A forum group: each topic has its own message_thread_id.
          if (m.is_topic_message && m.message_thread_id) {
            const topic = m.forum_topic_created?.name ?? m.reply_to_message?.forum_topic_created?.name ?? `topic ${m.message_thread_id}`;
            chats.set(`${id}/${m.message_thread_id}`, { chatId: id, name: `${chat.title ?? ''} > ${topic}`, username: chat.username ?? null, type: 'topic', threadId: String(m.message_thread_id) });
          }
        }
      }
      return [...chats.values()];
    },

    /**
     * Send plain text to the chat of `channel` (its own chat/topic, else the default chat).
     * Never throws: returns 'ok', 'off', 'not configured' or 'failed: …'.
     */
    async send(text, { channel } = {}) {
      const c = load();
      const route = channel ? c?.routes?.[channel] : undefined;
      if (route?.off) return 'off';
      const chatId = route?.chatId || c?.chatId;
      if (!c || !chatId) return 'not configured';
      try {
        await call(c.botToken, 'sendMessage', { chat_id: chatId, ...(route?.threadId ? { message_thread_id: Number(route.threadId) } : {}), text: String(text).slice(0, MAX_TEXT), disable_web_page_preview: true });
        lastSentAt = now().toISOString();
        lastError = null;
        return 'ok';
      } catch (err) {
        lastError = err.message;
        return `failed: ${err.message}`;
      }
    },
  };
}

/** Validate per-channel routes: { [channel]: { chatId?, threadId?, off? } }. Empty chatId = the default chat. */
export function cleanChannelRoutes(routes) {
  if (!routes || typeof routes !== 'object' || Array.isArray(routes)) throw new TelegramError('routes must be an object keyed by channel');
  const out = {};
  for (const [channel, r] of Object.entries(routes)) {
    if (!CHANNELS[channel]) throw new TelegramError(`unknown channel "${channel}" (${Object.keys(CHANNELS).join(', ')})`);
    const chatId = r?.chatId === undefined || r?.chatId === null ? '' : String(r.chatId).trim();
    const threadId = r?.threadId === undefined || r?.threadId === null ? '' : String(r.threadId).trim();
    if (chatId && !CHAT_RE.test(chatId)) throw new TelegramError(`${channel}: chat id must be a number`);
    if (threadId && !THREAD_RE.test(threadId)) throw new TelegramError(`${channel}: topic id must be a number`);
    out[channel] = { chatId, threadId, off: Boolean(r?.off) };
  }
  return out;
}
