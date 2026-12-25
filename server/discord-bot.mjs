import { createPublicKey, verify as verifySignature } from 'node:crypto';
import { HttpError } from './http.mjs';
import { parseRemind, plainParse } from './remind-parse.mjs';
import { BUTTON_URL_MAX, cleanLinks, domainOf, escapeMd, fmtIst, fmtMinutes, istAt, linkMismatch, PRIORITIES, scheduleLine } from './reminders.mjs';

/**
 * The two-way Discord bot (docs/plans/discord-bot, phase 2).
 *
 * In:  Discord POSTs slash commands and button presses to /discord/interactions
 *      (an HTTP interactions endpoint: no gateway connection, no Message
 *      Content intent). Each request is checked with Ed25519 against
 *      DISCORD_PUBLIC_KEY and must be at most 5 minutes old; only your own
 *      Discord user id is obeyed.
 * Out: the bot token (sealed in secrets.sqlite as "discord_bot", set with
 *      `npm run discord -- set-bot`, read from stdin) posts reminders: one main
 *      message per reminder with buttons, edited in place, and a small ping
 *      under it for each nag (the previous ping is deleted). Messages go to
 *      your DMs, or to a channel when one is given at set-bot.
 *
 * Mentions: allowed_mentions is empty on every message except a ping in a
 * server channel, which may mention only you. Reminder (and later mail) text
 * has its markdown escaped, so it cannot hide links or ping anyone.
 */

const API = 'https://discord.com/api/v10';
const TIMEOUT_MS = 10_000;
const SEALED_NAME = 'discord_bot';
const MAX_AGE_S = 300;
const EPHEMERAL = 64;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
const USER_AGENT = 'DiscordBot (https://discord.com/developers/docs, 1) job-hunt-server';
const LIST_MAX = 1900;

/** Interaction and response types (discord.com/developers/docs/interactions/receiving-and-responding). */
const T = { PING: 1, COMMAND: 2, COMPONENT: 3, AUTOCOMPLETE: 4 };
const R = { PONG: 1, MESSAGE: 4, DEFERRED: 5, UPDATE: 7, CHOICES: 8 };

export class DiscordBotError extends Error {
  /** @param {string} message @param {number} [status] */
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/**
 * Discord's request signature: Ed25519 over timestamp + raw body.
 * @param {string} publicKeyHex @param {string} signatureHex @param {string} timestamp @param {Buffer} body
 */
export function verifyDiscordRequest(publicKeyHex, signatureHex, timestamp, body) {
  if (!/^[0-9a-f]{64}$/i.test(publicKeyHex ?? '') || !/^[0-9a-f]{128}$/i.test(signatureHex ?? '') || !/^\d{1,12}$/.test(timestamp ?? '')) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(publicKeyHex, 'hex')]), format: 'der', type: 'spki' });
    return verifySignature(null, Buffer.concat([Buffer.from(timestamp, 'utf8'), body]), key, Buffer.from(signatureHex, 'hex'));
  } catch {
    return false;
  }
}

const reminderOption = { type: 3, name: 'reminder', description: 'Start typing to pick one', required: true, autocomplete: true };
const SNOOZE_CHOICES = [
  { name: '30 minutes', value: '30m' },
  { name: '1 hour', value: '1h' },
  { name: '3 hours', value: '3h' },
  { name: 'tomorrow 9am', value: 'tomorrow' },
];

/** Slash commands, registered with `npm run discord -- commands`. */
export const COMMANDS = [
  {
    name: 'remind',
    description: 'Set a reminder that nags until you act',
    options: [
      { type: 3, name: 'text', description: 'What and when, e.g. call Rahul tomorrow 10am every 20m', required: true, max_length: 500 },
      { type: 3, name: 'link', description: 'A link to open from the reminder (http or https)', required: false, max_length: 1000 },
      { type: 3, name: 'priority', description: 'critical: every 15m, high: 1h, normal: 30m, low: digest only', required: false, choices: PRIORITIES.map((p) => ({ name: p, value: p })) },
    ],
  },
  { name: 'today', description: 'Open reminders due today, and overdue ones' },
  { name: 'overdue', description: 'Open reminders past their due time' },
  { name: 'reminders', description: 'All open reminders' },
  { name: 'digest', description: 'Overdue, today, the next 7 days, and quiet ones' },
  { name: 'snooze', description: 'Pause a reminder', options: [reminderOption, { type: 3, name: 'for', description: 'How long', required: true, choices: SNOOZE_CHOICES }] },
  { name: 'done', description: 'Mark a reminder done', options: [reminderOption] },
].map((c) => ({ ...c, type: 1, integration_types: [0], contexts: [0, 1] }));

const INTERVAL_CHOICES = [10, 15, 20, 30, 60, 120, 240, 480];
const short = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const firstLine = (t) => String(t).split('\n')[0];
const dueKey = (r) => Date.parse(r.dueAt).toString(36);
const ephemeral = (content, extra = {}) => ({ type: R.MESSAGE, data: { content, flags: EPHEMERAL, allowed_mentions: { parse: [] }, ...extra } });

/** "✅ Done Tue 22 Dec 10:12 IST" and friends. */
function stateLine(r) {
  switch (r.state) {
    case 'pending':
      return r.nextNagAt ? `Waiting: first nag ${fmtIst(new Date(r.nextNagAt))}` : 'Waiting';
    case 'nagging':
      return r.nextNagAt ? `🔔 Nagging, next ${fmtIst(new Date(r.nextNagAt))}` : '🔔 Nagging';
    case 'snoozed':
      return `😴 Snoozed until ${fmtIst(new Date(r.snoozedUntil))}`;
    case 'quiet':
      return '🔕 Not nagging (still open, shown in the digest)';
    case 'done':
      return `✅ Done ${fmtIst(new Date(r.closedAt ?? r.updatedAt))}`;
    case 'seen':
      return `👀 Seen ${fmtIst(new Date(r.closedAt ?? r.updatedAt))}`;
    case 'cancelled':
      return `✖ Cancelled ${fmtIst(new Date(r.closedAt ?? r.updatedAt))}`;
    default:
      return r.state;
  }
}

const isOpen = (r) => ['pending', 'nagging', 'snoozed', 'quiet'].includes(r.state);

/** Link buttons: http/https only (checked when saved), at most 5, labelled with their domain. Too long for Discord = no button. */
function linkRow(r) {
  const links = (r.links ?? []).filter((l) => l.url.length <= BUTTON_URL_MAX).slice(0, 5);
  if (!links.length) return [];
  return [
    {
      type: 1,
      components: links.map((l) => {
        const domain = domainOf(l.url);
        const label = l.label && linkMismatch(l.label, l.url) ? `⚠ ${domain}` : l.label ? `${l.label} (${domain})` : domain;
        return { type: 2, style: 5, label: short(label, 80), url: l.url };
      }),
    },
  ];
}

/**
 * The reminder's main message: text, schedule, state, buttons. A mail alert
 * (source "mail") shows its first line in bold and the rest plain, and has a
 * row with Draft reply and Mute sender; its Cancel is called Dismiss.
 */
export function renderReminder(r) {
  const mail = r.source === 'mail';
  const [first, ...rest] = String(r.text).split('\n');
  const lines = [`${mail ? '📧' : '⏰'} **${escapeMd(first)}**`, ...rest.map((l) => escapeMd(l)), scheduleLine(r), stateLine(r)];
  for (const l of r.links ?? []) {
    if (l.label && linkMismatch(l.label, l.url)) lines.push(`⚠ "${escapeMd(l.label)}" goes to ${domainOf(l.url)}: check before opening`);
  }
  // Your own link that is too long for a button is shown as text, while the message has room (2000 characters).
  if (!mail) {
    for (const l of r.links ?? []) if (l.url.length > BUTTON_URL_MAX && lines.join('\n').length + l.url.length < 1950) lines.push(`<${l.url}>`);
  }
  lines.push(`-# ${r.id}`);
  const k = `${r.id}:${dueKey(r)}`;
  const btn = (style, label, code) => ({ type: 2, style, label, custom_id: `r:${code}:${k}` });
  const actions = isOpen(r)
    ? [
        { type: 1, components: [btn(3, 'Done', 'd'), btn(2, 'Seen', 's'), btn(2, 'Snooze 1h', 'z60'), btn(2, 'Snooze 3h', 'z180'), btn(2, 'Tomorrow 9am', 'zam')] },
        { type: 1, components: [btn(2, r.state === 'quiet' ? 'Nag again' : 'Stop nagging', r.state === 'quiet' ? 'i' : 'q'), btn(2, 'Change interval', 'i'), btn(4, mail ? 'Dismiss' : 'Cancel', 'c')] },
        ...(mail ? [{ type: 1, components: [btn(1, 'Draft reply', 'dr'), btn(2, 'Mute sender', 'mu')] }] : []),
      ]
    : [];
  return { content: lines.join('\n'), components: [...actions, ...linkRow(r)], allowed_mentions: { parse: [] } };
}

/** A list for /today, /overdue, /reminders, /digest. */
function listText(title, rows, empty) {
  if (!rows.length) return `**${title}**\n${empty}`;
  const out = [`**${title}** (${rows.length})`];
  for (const [i, r] of rows.entries()) {
    const line = `• ${escapeMd(short(firstLine(r.text), 120))}: ${fmtIst(new Date(r.dueAt))}, ${r.state}${r.nagMinutes && r.state !== 'quiet' ? ` every ${fmtMinutes(r.nagMinutes)}` : ''} \`${r.id}\``;
    if (out.join('\n').length + line.length > LIST_MAX) {
      out.push(`…and ${rows.length - i} more`);
      break;
    }
    out.push(line);
  }
  return out.join('\n');
}

/**
 * The digest (/digest, and the 9:00 / 20:00 digests of delivery.mjs): overdue,
 * later today, the next 7 days, and quiet items. At most 2000 characters.
 * @param {any[]} all open reminders
 * @param {Date} t now
 * @param {string} [title]
 */
export function digestText(all, t, title) {
  const endOfToday = new Date(istAt(t, 0).getTime() + DAY);
  const week = new Date(endOfToday.getTime() + 7 * DAY);
  const quiet = all.filter((r) => r.state === 'quiet');
  const loud = all.filter((r) => r.state !== 'quiet');
  const parts = [
    ...(title ? [`**${title}**`] : []),
    listText('Overdue', loud.filter((r) => new Date(r.dueAt) <= t), 'none'),
    listText('Later today', loud.filter((r) => new Date(r.dueAt) > t && new Date(r.dueAt) < endOfToday), 'none'),
    listText('Next 7 days', loud.filter((r) => new Date(r.dueAt) >= endOfToday && new Date(r.dueAt) < week), 'none'),
    listText('Quiet (not nagging)', quiet, 'none'),
  ];
  return short(parts.join('\n\n'), 2000);
}

/**
 * @param {{
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   sealer: ReturnType<typeof import('./crypto.mjs').createSealer>,
 *   applicationId?: string,
 *   publicKey?: string,
 *   reminders: () => ReturnType<typeof import('./reminders.mjs').createReminders>,
 *   ai?: { configured(): boolean, json(req: any): Promise<any> },
 *   mail?: () => { draftReply(id: string): Promise<{ link: string, aiWritten: boolean }>, senderOf(id: string): string, mute(id: string, o?: { via?: string }): string } | undefined,
 *   fetch?: typeof fetch,
 *   now?: () => Date,
 *   log?: (line: string) => void,
 * }} deps `reminders` (and `mail`, the mail alerts) are getters: they and the bot need each other
 */
export function createDiscordBot({ secrets, sealer, applicationId, publicKey, reminders, ai, mail = () => undefined, fetch: fetchImpl = fetch, now = () => new Date(), log = () => {} }) {
  let lastSentAt = null;
  let lastError = null;
  let lastInteractionAt = null;

  /** @returns {{ botToken: string, userId: string, channelId: string, dm: boolean, botName?: string, botId?: string } | undefined} */
  function load() {
    const sealed = secrets.sealed.get(SEALED_NAME);
    return sealed ? JSON.parse(sealer.open(sealed)) : undefined;
  }

  const scrub = (text, token) => (token ? String(text).split(token).join('<bot token>') : String(text));

  /** One Discord API call. Throws DiscordBotError (token removed). One retry on a short rate limit. */
  async function call(method, path, body, { token = load()?.botToken, retried = false } = {}) {
    let res;
    try {
      res = await fetchImpl(`${API}${path}`, {
        method,
        headers: { 'user-agent': USER_AGENT, ...(token ? { authorization: `Bot ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new DiscordBotError(`Discord unreachable: ${scrub(err.message, token)}`);
    }
    if (res.status === 204) return {};
    const data = await res.json().catch(() => ({}));
    if (res.status === 429) {
      const wait = Number(data.retry_after ?? 1);
      if (!retried && wait <= 5) {
        await new Promise((r) => setTimeout(r, wait * 1000));
        return call(method, path, body, { token, retried: true });
      }
      throw new DiscordBotError(`Discord rate limit: try again in ${Math.ceil(wait)} s`, 429);
    }
    if (res.status === 401) throw new DiscordBotError('Discord says the bot token is not valid (reset it in the Developer Portal, then npm run discord -- set-bot)', 401);
    if (!res.ok) throw new DiscordBotError(`Discord ${res.status}: ${scrub(data.message ?? 'error', token)}`, res.status);
    return data;
  }

  /** Delete a message, ignoring one that is already gone. */
  async function remove(channelId, messageId) {
    if (!channelId || !messageId) return;
    try {
      await call('DELETE', `/channels/${channelId}/messages/${messageId}`);
    } catch (err) {
      if (err.status !== 404) throw err;
    }
  }

  const deleteLater = (r) => {
    if (!r.discordPingId) return;
    remove(r.discordChannelId, r.discordPingId)
      .then(() => reminders().note(r.id, { discordPingId: null }))
      .catch((err) => log(`discord bot: delete ping: ${err.message}`));
  };

  const audit = (action, target, ok = true, error = null) => {
    try {
      secrets.audit.add({ via: 'discord', action, target, ok, error });
    } catch {}
  };

  // ---- commands ------------------------------------------------------------

  const openRows = () => reminders().list();
  const endOfToday = () => new Date(istAt(now(), 0).getTime() + DAY);

  async function createFromText(opts) {
    const parsed = await parseRemind(opts.text, { now: now(), ai });
    const r = reminders().create({
      text: parsed.task,
      dueAt: parsed.dueAt,
      priority: opts.priority ?? parsed.priority ?? 'normal',
      ...(parsed.nagMinutes ? { nagMinutes: Math.min(Math.max(parsed.nagMinutes, 5), 7 * 24 * 60) } : {}),
      repeat: parsed.repeat ?? null,
      links: opts.link ? cleanLinks([opts.link]) : [],
      source: 'discord',
    });
    const how = parsed.via === 'ai' ? '\n-# read by AI' : parsed.note ? `\n-# read by the fixed rules (${short(parsed.note, 150)})` : '';
    const k = `${r.id}:${dueKey(r)}`;
    return {
      content: `⏰ Reminder set: **${escapeMd(r.text)}**\n${scheduleLine(r)}${how}\n-# ${r.id}`,
      components: [{ type: 1, components: [{ type: 2, style: 2, label: 'Change interval', custom_id: `r:i:${k}` }, { type: 2, style: 4, label: 'Cancel', custom_id: `r:c:${k}` }] }, ...linkRow(r)],
      allowed_mentions: { parse: [] },
    };
  }

  async function command(i) {
    const opts = Object.fromEntries((i.data.options ?? []).map((o) => [o.name, o.value]));
    const name = i.data.name;
    audit('discord_command', name);
    if (name === 'remind') {
      const text = String(opts.text ?? '');
      // AI can take longer than Discord's 3 seconds: answer "thinking..." and edit it after.
      const needsAi = !plainParse(text, now())?.confident && ai?.configured();
      if (needsAi) {
        return {
          body: { type: R.DEFERRED },
          after: async () => {
            let data;
            try {
              data = await createFromText(opts);
            } catch (err) {
              data = { content: `Not set: ${err.message}`, allowed_mentions: { parse: [] } };
            }
            await call('PATCH', `/webhooks/${applicationId}/${i.token}/messages/@original`, data, { token: null });
          },
        };
      }
      return { body: { type: R.MESSAGE, data: await createFromText(opts) } };
    }
    const all = openRows();
    const t = now();
    if (name === 'today') return { body: ephemeral(listText('Due today or overdue', all.filter((r) => new Date(r.dueAt) < endOfToday()), 'Nothing due today.')) };
    if (name === 'overdue') return { body: ephemeral(listText('Overdue', all.filter((r) => new Date(r.dueAt) <= t), 'Nothing overdue.')) };
    if (name === 'reminders') return { body: ephemeral(listText('Open reminders', all, 'No open reminders.')) };
    if (name === 'digest') return { body: ephemeral(digestText(all, t)) };
    if (name === 'snooze') {
      const until = opts.for === 'tomorrow' ? istAt(new Date(t.getTime() + DAY), 9) : new Date(t.getTime() + { '30m': 30, '1h': 60, '3h': 180 }[opts.for] * MIN);
      const r = reminders().act(String(opts.reminder), 'snooze', { until, via: 'discord' }).reminder;
      return { body: ephemeral(`😴 ${escapeMd(short(r.text, 150))}: ${stateLine(r)}`) };
    }
    if (name === 'done') {
      const res = reminders().act(String(opts.reminder), 'done', { via: 'discord' });
      return { body: ephemeral(res.changed ? `✅ ${escapeMd(short(res.reminder.text, 150))}: ${stateLine(res.reminder)}` : `Nothing changed: it is ${res.reminder.state}.`) };
    }
    return { body: ephemeral(`Unknown command /${name}`) };
  }

  function autocomplete(i) {
    const focused = (i.data.options ?? []).find((o) => o.focused);
    const q = String(focused?.value ?? '').toLowerCase();
    const choices = openRows()
      .filter((r) => !q || r.text.toLowerCase().includes(q) || r.id.startsWith(q))
      .slice(0, 25)
      .map((r) => ({ name: short(`${firstLine(r.text)} · ${fmtIst(new Date(r.dueAt))}`, 100), value: r.id }));
    return { body: { type: R.CHOICES, data: { choices } } };
  }

  /** A button or the interval menu. custom_id: r:<code>:<reminder id>:<due time, base 36>. */
  function component(i) {
    const m = /^r:([a-z0-9]+):(rem_[0-9a-f]+):([0-9a-z]+)$/.exec(i.data.custom_id ?? '');
    if (!m) return { body: ephemeral('This button is from an older version; use /reminders.') };
    const [, code, id, due] = m;
    const expect = { dueAt: new Date(parseInt(due, 36)).toISOString() };
    const t = now();
    audit('discord_button', `${code} ${id}`);
    if (code === 'i') {
      const options = [...INTERVAL_CHOICES.map((n) => ({ label: `every ${fmtMinutes(n)}`, value: String(n) })), { label: 'digest only (stop nagging)', value: 'digest' }];
      return { body: ephemeral('How often should it nag?', { components: [{ type: 1, components: [{ type: 3, custom_id: `r:iv:${id}:${due}`, options }] }] }) };
    }
    if (code === 'iv') {
      const v = i.data.values?.[0];
      const res = reminders().act(id, 'interval', { nagMinutes: v === 'digest' ? null : Number(v), expect, via: 'discord' });
      const text = res.changed ? (v === 'digest' ? 'Not nagging now; it stays in the digest.' : `Nagging every ${fmtMinutes(Number(v))} now.`) : `Nothing changed: it is ${res.reminder.state}.`;
      return { body: { type: R.UPDATE, data: { content: text, components: [] } } };
    }
    if (code === 'dr' || code === 'mu' || code === 'mc') {
      const m2 = mail();
      if (!m2) return { body: ephemeral('Mail alerts are not available on this server.') };
      if (code === 'dr') {
        // AI and Gmail can take longer than Discord's 3 seconds: answer "thinking..." (only you see it), then edit it.
        return {
          body: { type: R.DEFERRED, data: { flags: EPHEMERAL } },
          after: async () => {
            let data;
            try {
              const d = await m2.draftReply(id);
              data = {
                content: `📝 Draft reply saved in Gmail${d.aiWritten ? ', written by AI: check every word before you send it' : ' (empty: write your reply there)'}. Nothing was sent.`,
                components: [{ type: 1, components: [{ type: 2, style: 5, label: 'Open the draft', url: d.link }] }],
              };
            } catch (err) {
              data = { content: `Could not make the draft: ${err.message}` };
            }
            await call('PATCH', `/webhooks/${applicationId}/${i.token}/messages/@original`, { ...data, allowed_mentions: { parse: [] } }, { token: null });
          },
        };
      }
      if (code === 'mu') {
        const who = m2.senderOf(id);
        return {
          body: ephemeral(`Mute ${escapeMd(who)}? Their mail will not alert you any more, and this alert is dismissed. (Undo: \`npm run keys -- mutes remove ${who.replace(/`/g, '')}\`)`, {
            components: [{ type: 1, components: [{ type: 2, style: 4, label: `Mute ${short(who, 60)}`, custom_id: `r:mc:${id}:${due}` }] }],
          }),
        };
      }
      const who = m2.mute(id, { via: 'discord' });
      return { body: { type: R.UPDATE, data: { content: `🔇 Muted ${escapeMd(who)}; this alert is dismissed.`, components: [] } } };
    }
    const actions = {
      d: ['done', {}],
      s: ['seen', {}],
      z60: ['snooze', { minutes: 60 }],
      z180: ['snooze', { minutes: 180 }],
      zam: ['snooze', { until: istAt(new Date(t.getTime() + DAY), 9) }],
      q: ['quiet', {}],
      c: ['cancel', {}],
    };
    const a = actions[code];
    if (!a) return { body: ephemeral('Unknown button.') };
    const current = reminders().get(id);
    // A press on the main message updates that message in the reply; one on another message (the
    // /remind confirmation) updates that one, and the main message is edited by onChange.
    const onMain = i.message?.id && i.message.id === current.discordMessageId;
    const res = reminders().act(id, a[0], { ...a[1], expect, via: onMain ? 'button' : 'discord' });
    const r = res.reminder;
    return { body: { type: R.UPDATE, data: renderReminder(r) }, after: async () => res.changed && deleteLater(current) };
  }

  const api = {
    /** Everything needed to post and to receive. */
    configured: () => Boolean(load() && applicationId && publicKey),
    canPost: () => Boolean(load()),

    /** Safe to show anywhere: no token. */
    status() {
      const c = load();
      return {
        configured: api.configured(),
        bot: c ? { name: c.botName ?? null, id: c.botId ?? null } : null,
        userIdSet: Boolean(c?.userId),
        target: c ? (c.dm ? 'DM' : `channel ${c.channelId}`) : null,
        applicationId: Boolean(applicationId),
        publicKey: Boolean(publicKey),
        lastSentAt,
        lastError,
        lastInteractionAt,
      };
    },

    /**
     * Check the token with Discord, then seal it with your user id and where to post
     * (your DMs unless a channel id is given).
     * @param {{ botToken: string, userId: string, channelId?: string }} input
     */
    async save({ botToken, userId, channelId }) {
      const token = String(botToken ?? '').trim();
      const user = String(userId ?? '').trim();
      const channel = String(channelId ?? '').trim();
      if (!/^[A-Za-z0-9_.-]{50,120}$/.test(token)) throw new DiscordBotError('that does not look like a bot token (Developer Portal > your app > Bot > Reset Token)');
      if (!/^\d{15,25}$/.test(user)) throw new DiscordBotError('your Discord user id is a number of 15-25 digits (Discord settings > Advanced > Developer Mode, then right-click your name > Copy User ID)');
      if (channel && !/^\d{15,25}$/.test(channel)) throw new DiscordBotError('the channel id is a number of 15-25 digits');
      const me = await call('GET', '/users/@me', undefined, { token });
      if (!me.bot) throw new DiscordBotError('that token is not a bot token');
      let target;
      if (channel) {
        await call('GET', `/channels/${channel}`, undefined, { token });
        target = { channelId: channel, dm: false };
      } else {
        const dm = await call('POST', '/users/@me/channels', { recipient_id: user }, { token });
        target = { channelId: String(dm.id), dm: true };
      }
      secrets.sealed.set(SEALED_NAME, sealer.seal(JSON.stringify({ botToken: token, userId: user, ...target, botName: me.username ?? null, botId: me.id ?? null })));
      lastError = null;
      return api.status();
    },

    clear() {
      secrets.sealed.remove(SEALED_NAME);
    },

    /** Register (replace) the slash commands. */
    async registerCommands() {
      if (!applicationId) throw new DiscordBotError('DISCORD_APPLICATION_ID is not set');
      if (!load()) throw new DiscordBotError('set the bot first: npm run discord -- set-bot');
      const out = await call('PUT', `/applications/${applicationId}/commands`, COMMANDS);
      return out.map?.((c) => c.name) ?? [];
    },

    /** A plain message to your DM/channel (digests). Returns its id. */
    async postText(content) {
      const c = load();
      if (!c) throw new DiscordBotError('the bot is not set up');
      try {
        const m = await call('POST', `/channels/${c.channelId}/messages`, { content: short(content, 2000), allowed_mentions: { parse: [] } });
        lastSentAt = now().toISOString();
        lastError = null;
        return m.id;
      } catch (err) {
        lastError = err.message;
        throw err;
      }
    },

    /** A message from the bot to your DM/channel (dashboard/CLI test). */
    async test(text = 'Test message from the Job Hunt bot.') {
      const c = load();
      if (!c) throw new DiscordBotError('the bot is not set up (npm run discord -- set-bot)');
      const m = await call('POST', `/channels/${c.channelId}/messages`, { content: text, allowed_mentions: { parse: [] } });
      return { id: m.id };
    },

    /**
     * One nag: edit (or post) the reminder's main message, post a ping under it,
     * delete the previous ping. Returns the ids for reminders.note().
     */
    async postNag(r) {
      const c = load();
      if (!c) throw new DiscordBotError('the bot is not set up');
      const payload = renderReminder(r);
      try {
        let mainId = r.discordChannelId === c.channelId ? r.discordMessageId : null;
        if (mainId) {
          try {
            await call('PATCH', `/channels/${c.channelId}/messages/${mainId}`, payload);
          } catch (err) {
            if (err.status !== 404) throw err;
            mainId = null; // you deleted it: post a new one
          }
        }
        const created = !mainId;
        if (created) mainId = (await call('POST', `/channels/${c.channelId}/messages`, payload)).id;
        let pingId = null;
        // A new message in a DM notifies by itself; anything else needs a ping.
        if (!(created && c.dm)) {
          const ping = await call('POST', `/channels/${c.channelId}/messages`, {
            content: `${c.dm ? '' : `<@${c.userId}> `}${r.source === 'mail' ? '📧' : '⏰'} ${escapeMd(short(String(r.text).split('\n')[0], 120))}${r.nagCount > 1 ? ` (nag #${r.nagCount})` : ''}`,
            allowed_mentions: { parse: [], users: c.dm ? [] : [c.userId] },
            message_reference: { message_id: mainId, fail_if_not_exists: false },
          });
          pingId = ping.id;
        }
        if (r.discordPingId && r.discordPingId !== pingId) await remove(r.discordChannelId ?? c.channelId, r.discordPingId).catch((err) => log(`discord bot: delete ping: ${err.message}`));
        lastSentAt = now().toISOString();
        lastError = null;
        return { messageId: mainId, pingId, channelId: c.channelId };
      } catch (err) {
        lastError = err.message;
        throw err;
      }
    },

    /** A reminder changed outside its own message (slash command, MCP, REST): edit its message. */
    async onChange(r, via) {
      if (via === 'button' || !r.discordMessageId || !load()) return;
      try {
        await call('PATCH', `/channels/${r.discordChannelId}/messages/${r.discordMessageId}`, renderReminder(r));
      } catch (err) {
        if (err.status === 404) reminders().note(r.id, { discordMessageId: null });
        else throw err;
      }
      if (r.state !== 'nagging') deleteLater(r);
    },

    /**
     * POST /discord/interactions. Returns the HTTP answer, and optionally work to
     * run after it is sent (Discord wants an answer within 3 seconds).
     * @param {Buffer} raw
     * @param {Record<string, string | string[] | undefined>} headers
     * @returns {Promise<{ status: number, body: any, after?: () => Promise<unknown> }>}
     */
    async handleInteraction(raw, headers) {
      if (!publicKey || !applicationId) return { status: 503, body: { error: 'Discord interactions are not set up on this server (DISCORD_PUBLIC_KEY, DISCORD_APPLICATION_ID)' } };
      const sig = String(headers['x-signature-ed25519'] ?? '');
      const ts = String(headers['x-signature-timestamp'] ?? '');
      if (!verifyDiscordRequest(publicKey, sig, ts, raw)) return { status: 401, body: { error: 'invalid request signature' } };
      if (Math.abs(now().getTime() / 1000 - Number(ts)) > MAX_AGE_S) return { status: 401, body: { error: 'request too old' } };
      let i;
      try {
        i = JSON.parse(raw.toString('utf8'));
      } catch {
        return { status: 400, body: { error: 'invalid JSON' } };
      }
      if (i.type === T.PING) return { status: 200, body: { type: R.PONG } };
      lastInteractionAt = now().toISOString();
      const c = load();
      const userId = i.member?.user?.id ?? i.user?.id;
      if (!c || userId !== c.userId) {
        audit('discord_rejected', String(userId ?? ''), false, c ? 'not the owner' : 'bot not set up');
        if (i.type === T.AUTOCOMPLETE) return { status: 200, body: { type: R.CHOICES, data: { choices: [] } } };
        return { status: 200, body: ephemeral(c ? 'This bot only takes orders from its owner.' : 'This bot is not set up yet.') };
      }
      try {
        const out = i.type === T.COMMAND ? await command(i) : i.type === T.AUTOCOMPLETE ? autocomplete(i) : i.type === T.COMPONENT ? component(i) : { body: ephemeral('Not supported.') };
        return { status: 200, ...out };
      } catch (err) {
        if (err instanceof HttpError) return { status: 200, body: ephemeral(err.message) };
        log(`discord bot: interaction: ${err.message}`);
        return { status: 200, body: ephemeral('Something went wrong on the server; try again.') };
      }
    },
  };
  return api;
}
