import { requireScope } from './auth.mjs';
import { HttpError } from './http.mjs';

/**
 * Discord, send-only, through one incoming webhook (Server Settings >
 * Integrations > Webhooks in Discord). Agents and scripts call it with their
 * API key (scope discord:send) over MCP (`send_discord_message`) or REST
 * (`POST /api/discord/send`); they never see the webhook URL.
 *
 * Security:
 *   - the webhook URL works like a password (whoever has it can post), so it
 *     is sealed in secrets.sqlite (sealed_values "discord"), never returned by
 *     the API, and its token is scrubbed from every error message
 *   - only discord.com / discordapp.com webhook URLs are accepted, so a saved
 *     value cannot turn the server into a request proxy
 *   - allowed_mentions is empty on every message: "@everyone" or "<@id>" in the
 *     text stays text and pings nobody
 *   - every send is in the audit log (key, via, ok/error, length, preview)
 *
 * Plan and reasons: docs/plans/discord/README.md
 */

const TIMEOUT_MS = 10_000;
const PART_MAX = 2000; // Discord's content limit per message
const MAX_PARTS = 4;
const MAX_TEXT = PART_MAX * MAX_PARTS;
const NAME_MAX = 80;
const URL_RE = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d{1,2}\/)?webhooks\/(\d{15,25})\/([A-Za-z0-9._-]{30,120})\/?$/;
const SEALED_NAME = 'discord';

export class DiscordError extends Error {}

/** Split text into parts of at most `max` characters, preferring line breaks, then spaces. */
export function splitMessage(text, max = PART_MAX) {
  const parts = [];
  let rest = String(text);
  while (rest.length > max) {
    const slice = rest.slice(0, max);
    let cut = slice.lastIndexOf('\n');
    if (cut < max / 2) cut = slice.lastIndexOf(' ');
    if (cut < max / 2) cut = max;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^[\n ]/, '');
  }
  if (rest.trim()) parts.push(rest);
  return parts;
}

/**
 * @param {{
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   sealer: ReturnType<typeof import('./crypto.mjs').createSealer>,
 *   fetch?: typeof fetch,
 *   now?: () => Date,
 * }} deps
 */
export function createDiscord({ secrets, sealer, fetch: fetchImpl = fetch, now = () => new Date() }) {
  let lastSentAt = null;
  let lastError = null;

  /** @returns {{ webhookUrl: string, webhookId: string, name?: string | null, channelId?: string | null } | undefined} */
  function load() {
    const sealed = secrets.sealed.get(SEALED_NAME);
    return sealed ? JSON.parse(sealer.open(sealed)) : undefined;
  }

  const scrub = (text, url) => {
    let out = String(text);
    const token = url?.match(URL_RE)?.[2];
    if (url) out = out.split(url).join('<webhook url>');
    if (token) out = out.split(token).join('<webhook token>');
    return out;
  };

  /** One webhook call. Throws DiscordError with the URL and token removed. */
  async function call(url, method, body) {
    let res;
    try {
      res = await fetchImpl(method === 'POST' ? `${url}?wait=true` : url, {
        method,
        headers: body ? { 'content-type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new DiscordError(`Discord unreachable: ${scrub(err.message, url)}`);
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 429) throw new DiscordError(`Discord rate limit: try again in ${Math.ceil(Number(data.retry_after ?? 1))} s`);
    if (res.status === 401 || res.status === 404) throw new DiscordError('Discord says this webhook does not exist any more (deleted or URL wrong): save a new webhook URL');
    if (!res.ok) throw new DiscordError(`Discord: ${scrub(data.message ?? `HTTP ${res.status}`, url)}`);
    return data;
  }

  const api = {
    configured: () => Boolean(load()),

    /** Safe to show anywhere: no URL, no token. */
    status() {
      const c = load();
      const assistantTarget = c?.webhookId && c.channelId ? `${c.webhookId}:${c.channelId}` : null;
      return { configured: Boolean(c), assistantTarget, name: c?.name ?? null, channelId: c?.channelId ?? null, webhookId: c?.webhookId ?? null, lastSentAt, lastError };
    },

    /** Save the webhook URL after checking with Discord that it exists. */
    async save({ webhookUrl }) {
      const url = String(webhookUrl ?? '').trim();
      if (!url) throw new DiscordError('webhookUrl required (Discord: channel settings > Integrations > Webhooks > Copy Webhook URL)');
      const m = url.match(URL_RE);
      if (!m) throw new DiscordError('that is not a Discord webhook URL (https://discord.com/api/webhooks/<id>/<token>)');
      const info = await call(url, 'GET');
      secrets.sealed.set(SEALED_NAME, sealer.seal(JSON.stringify({ webhookUrl: url, webhookId: m[1], name: info.name ?? null, channelId: info.channel_id ?? null })));
      lastError = null;
      return api.status();
    },

    clear() {
      secrets.settings.set({ assistantWebhookTarget: '' });
      secrets.sealed.remove(SEALED_NAME);
      lastSentAt = null;
      lastError = null;
    },

    /**
     * Post text (split over up to 4 messages when longer than 2000 characters).
     * Throws DiscordError. Returns the Discord message ids.
     * @param {{ content: string, username?: string, silent?: boolean }} input
     */
    async send({ content, username, silent }) {
      const c = load();
      if (!c) throw new DiscordError('Discord is not set up on this server (dashboard > Settings > Discord, or npm run discord -- set)');
      const text = typeof content === 'string' ? content : '';
      if (!text.trim()) throw new DiscordError('content: the message text is empty');
      if (text.length > MAX_TEXT) throw new DiscordError(`content: at most ${MAX_TEXT} characters (got ${text.length})`);
      // Discord refuses display names containing "discord" or "clyde".
      const name = typeof username === 'string' ? username.replace(/discord|clyde/gi, '').replace(/^[\s._-]+|[\s._-]+$/g, '').slice(0, NAME_MAX) : '';
      const parts = splitMessage(text);
      const ids = [];
      try {
        for (const part of parts) {
          const msg = await call(c.webhookUrl, 'POST', {
            content: part,
            ...(name ? { username: name } : {}),
            allowed_mentions: { parse: [] },
            ...(silent ? { flags: 4096 } : {}), // SUPPRESS_NOTIFICATIONS
          });
          ids.push(String(msg.id ?? ''));
        }
      } catch (err) {
        lastError = err.message;
        throw err;
      }
      lastSentAt = now().toISOString();
      lastError = null;
      return { ok: true, parts: parts.length, messageIds: ids, channelId: c.channelId ?? null };
    },

    /**
     * send() for a caller: checks the discord:send scope, writes the audit log,
     * and turns DiscordError into HttpError 400 (503 when not set up).
     * @param {{ keyId?: string, name?: string, scopes: string[] }} principal
     * @param {string} via mcp | rest | dashboard
     */
    async sendAs(principal, via, input = {}) {
      requireScope(principal, 'discord:send');
      const text = typeof input.content === 'string' ? input.content : '';
      const detail = { chars: text.length, preview: text.slice(0, 120) };
      const target = load()?.name ?? null;
      try {
        // Default display name: the key's name, so you can see which agent posted.
        const r = await api.send({ content: input.content, username: input.username ?? principal.name, silent: Boolean(input.silent) });
        secrets.audit.add({ keyId: principal.keyId, keyName: principal.name, via, action: 'discord_send', target, ok: true, detail: { ...detail, parts: r.parts } });
        return r;
      } catch (err) {
        secrets.audit.add({ keyId: principal.keyId, keyName: principal.name, via, action: 'discord_send', target, ok: false, error: err.message, detail });
        if (err instanceof DiscordError) throw new HttpError(api.configured() ? 400 : 503, err.message);
        throw err;
      }
    },
  };
  return api;
}
