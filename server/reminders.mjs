import { randomBytes } from 'node:crypto';
import { HttpError } from './http.mjs';
import { REMINDER_OPEN_STATES } from './secrets.mjs';

/**
 * Reminders that nag until you act (docs/plans/discord-bot, phase 1).
 *
 * A reminder is due at `dueAt`. From then on it is posted again every
 * `nagMinutes` until you press Done, Seen, Snooze, Stop nagging or Cancel.
 * There is no limit on the number of nags (Ayush's decision, 2026-12-21).
 *
 *   pending   waiting for its due time
 *   nagging   due, posted every nagMinutes
 *   snoozed   paused until snoozedUntil, then nags again
 *   quiet     open but never posted (Stop nagging, or a digest-only reminder); shown in the digest
 *   seen, done, cancelled   closed. Done or Seen on a repeating reminder moves it to the next occurrence instead
 *
 * The ticker reads only `next_nag_at` (NULL = nothing to send). Each nag is
 * claimed in one compare-and-set UPDATE (on `version`) before it is sent, so
 * a restart or a second ticker can skip a nag but never send the same one
 * twice. Button presses use the same compare-and-set, and a press made for an
 * older occurrence (`expect.dueAt`) changes nothing.
 *
 * Quiet hours (settings reminderQuietStart..reminderQuietEnd, India time,
 * default 23:00-08:00) move nags to the end of the window. Critical
 * reminders ignore them.
 *
 * Times are India time (UTC+05:30, no daylight saving), whatever the server's
 * own time zone is, so "every day at 09:00" stays 09:00 on the temp box too.
 */

export const PRIORITIES = ['critical', 'high', 'normal', 'low'];
/** Default nag interval by priority, in minutes. null = digest only, never posted. */
export const DEFAULT_NAG_MINUTES = { critical: 15, high: 60, normal: 30, low: null };
export const REPEAT_UNITS = ['hour', 'day', 'weekday', 'week'];
export const REMINDER_ACTIONS = ['done', 'seen', 'snooze', 'quiet', 'cancel', 'interval'];
export const REMINDER_SOURCES = ['manual', 'discord', 'mcp', 'rest', 'mail', 'joblog'];

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const IST_OFFSET = 330 * MIN; // UTC+05:30
const TICK_MS = 30_000;
/** At most this many nags per tick: Discord allows about 30 webhook posts a minute. */
const NAGS_PER_TICK = 10;
/** A nag that failed to send is tried again this soon (if its interval is longer). */
const RETRY_MS = MIN;
const TEXT_MAX = 500;
const NAG_MIN = 5;
const NAG_MAX = 7 * 24 * 60;
const SNOOZE_MAX = 365 * DAY;
const LINKS_MAX = 5;
const LABEL_MAX = 80;
/** Discord refuses a whole message when a link button's URL is longer than this. */
export const BUTTON_URL_MAX = 512;
const URL_MAX = 1000; // 5 links + text stay under discord.mjs's 8000-character cap
const CLOSED = ['seen', 'done', 'cancelled'];

const iso = (d) => d.toISOString();
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Clock parts of a moment in India time. */
export function istParts(date) {
  const d = new Date(date.getTime() + IST_OFFSET);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth(), date: d.getUTCDate(), day: d.getUTCDay(), hour: d.getUTCHours(), minute: d.getUTCMinutes() };
}

/** The moment that is hour:minute India time on the same India-time day as `date`. */
export function istAt(date, hour, minute = 0) {
  const d = new Date(date.getTime() + IST_OFFSET);
  d.setUTCHours(hour, minute, 0, 0);
  return new Date(d.getTime() - IST_OFFSET);
}

/** "Tue 22 Dec 10:00 IST" */
export function fmtIst(date) {
  const p = istParts(date);
  const two = (n) => String(n).padStart(2, '0');
  return `${DAYS[p.day]} ${p.date} ${MONTHS[p.month]} ${two(p.hour)}:${two(p.minute)} IST`;
}

/** "20m", "1h", "1h 30m", "2d" */
export function fmtMinutes(m) {
  if (m % (24 * 60) === 0) return `${m / (24 * 60)}d`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return h ? (rest ? `${h}h ${rest}m` : `${h}h`) : `${rest}m`;
}

/**
 * @param {Date} date
 * @param {{ start: number, end: number } | null} quiet India-time hours; the window may cross midnight
 */
export function inQuietHours(date, quiet) {
  if (!quiet || quiet.start === quiet.end) return false;
  const { hour } = istParts(date);
  return quiet.start < quiet.end ? hour >= quiet.start && hour < quiet.end : hour >= quiet.start || hour < quiet.end;
}

/** `date`, or the end of the quiet window when `date` falls inside it. */
export function afterQuietHours(date, quiet) {
  if (!inQuietHours(date, quiet)) return date;
  let end = istAt(date, /** @type {{ end: number }} */ (quiet).end);
  if (end <= date) end = new Date(end.getTime() + DAY);
  return end;
}

/**
 * The first occurrence of a repeating reminder that is later than `after`.
 * Missed occurrences (server down, Done pressed late) are skipped, not replayed.
 * @param {Date} dueAt the current occurrence
 * @param {{ every: number, unit: string }} repeat
 * @param {Date} after
 */
export function nextOccurrence(dueAt, repeat, after) {
  const start = dueAt.getTime();
  const limit = Math.max(after.getTime(), start);
  if (repeat.unit === 'weekday') {
    // Every working day (Monday to Friday, India time) at the same clock time.
    let t = start + Math.max(1, Math.floor((limit - start) / DAY)) * DAY;
    while (t <= limit || [0, 6].includes(istParts(new Date(t)).day)) t += DAY;
    return new Date(t);
  }
  const len = repeat.every * { hour: HOUR, day: DAY, week: 7 * DAY }[repeat.unit];
  return new Date(start + (Math.floor((limit - start) / len) + 1) * len);
}

/** Host name of an http(s) URL, without "www.". */
export const domainOf = (url) => new URL(url).hostname.replace(/^www\./, '');

/**
 * True when a link's shown text names a different site than where it goes
 * ("paypal.com" pointing at evil.example): show "check before opening".
 */
export function linkMismatch(label, url) {
  const m = String(label ?? '').trim().match(/^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:?#]|$)/i);
  if (!m) return false;
  const shown = m[1].toLowerCase().replace(/^www\./, '');
  const real = domainOf(url).toLowerCase();
  return shown !== real && !real.endsWith(`.${shown}`);
}

/** Keep only http/https links, at most 5, each with an optional short label. Throws HttpError 400. */
export function cleanLinks(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new HttpError(400, 'links: a list of URLs or {url, label}');
  if (input.length > LINKS_MAX) throw new HttpError(400, `links: at most ${LINKS_MAX}`);
  return input.map((l) => {
    const raw = typeof l === 'string' ? l : l?.url;
    const label = typeof l === 'object' && l?.label ? String(l.label).trim().slice(0, LABEL_MAX) : undefined;
    let u;
    try {
      u = new URL(String(raw ?? '').trim());
    } catch {
      throw new HttpError(400, `links: not a URL: ${String(raw).slice(0, 100)}`);
    }
    if (!['http:', 'https:'].includes(u.protocol)) throw new HttpError(400, 'links: only http and https links');
    if (u.username || u.password) throw new HttpError(400, 'links: a link may not carry a user name or password');
    if (u.href.length > URL_MAX) throw new HttpError(400, `links: at most ${URL_MAX} characters`);
    return label ? { url: u.href, label } : { url: u.href };
  });
}

function cleanRepeat(v) {
  if (v === undefined || v === null) return null;
  const every = v.unit === 'weekday' ? 1 : Number(v.every ?? 1);
  if (!REPEAT_UNITS.includes(v.unit)) throw new HttpError(400, `repeat.unit: one of ${REPEAT_UNITS.join(', ')}`);
  if (!Number.isInteger(every) || every < 1 || every > 365) throw new HttpError(400, 'repeat.every: a whole number from 1 to 365');
  return { every, unit: v.unit };
}

function cleanNagMinutes(v) {
  if (v === null) return null;
  if (!Number.isInteger(v) || v < NAG_MIN || v > NAG_MAX) throw new HttpError(400, `nagMinutes: a whole number from ${NAG_MIN} to ${NAG_MAX}, or null for digest only`);
  return v;
}

function cleanDate(v, name) {
  const d = v instanceof Date ? v : new Date(String(v ?? ''));
  if (v === undefined || v === null || v === '' || Number.isNaN(d.getTime())) throw new HttpError(400, `${name}: a date and time (ISO 8601, e.g. 2026-12-22T10:00:00+05:30)`);
  return d;
}

function cleanText(v) {
  const text = typeof v === 'string' ? v.trim() : '';
  if (!text) throw new HttpError(400, 'text: what to remind you about');
  if (text.length > TEXT_MAX) throw new HttpError(400, `text: at most ${TEXT_MAX} characters`);
  return text;
}

/**
 * Text shown in Discord with its markdown switched off, so a reminder (or, in
 * phase 4, a mail subject) cannot hide a link behind other words with
 * [text](url), or format itself to look like something else.
 */
export const escapeMd = (s) => String(s).replace(/[\\*_~`|>[\]()<]/g, (c) => `\\${c}`).replace(/^([#-])/gm, '\\$1');

/** "due Tue 22 Dec 10:00 IST · nag every 30m · repeats every day · nag #3 · high" */
export function scheduleLine(r) {
  const bits = [`due ${fmtIst(new Date(r.dueAt))}`];
  if (r.nagMinutes) bits.push(`nag every ${fmtMinutes(r.nagMinutes)}`);
  if (r.repeat) bits.push(r.repeat.unit === 'weekday' ? 'repeats every weekday' : `repeats every ${r.repeat.every === 1 ? '' : `${r.repeat.every} `}${r.repeat.unit}${r.repeat.every === 1 ? '' : 's'}`);
  if (r.nagCount > 1) bits.push(`nag #${r.nagCount}`);
  if (r.priority !== 'normal') bits.push(r.priority);
  return bits.join(' · ');
}

/**
 * The text of one nag sent through the webhook (before the bot is set up).
 * Mentions are off on every Discord post (discord.mjs), so nothing in the text
 * can ping anyone.
 */
export function nagText(r) {
  const lines = [`⏰ ${escapeMd(r.text)}`, scheduleLine(r)];
  for (const l of r.links ?? []) {
    const flag = l.label && linkMismatch(l.label, l.url) ? ' ⚠ check before opening: the text and the link go to different sites' : '';
    lines.push(`🔗 ${l.label ? `${escapeMd(l.label)} ` : ''}(${domainOf(l.url)}) <${l.url}>${flag}`);
  }
  lines.push(`id ${r.id}`);
  return lines.join('\n');
}

/**
 * @param {{
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   send: (reminder: any, text: string) => Promise<string | { messageId?: string | null, pingId?: string | null, channelId?: string | null } | undefined>,
 *   ready?: () => boolean,
 *   onChange?: (reminder: any, via: string) => unknown,
 *   now?: () => Date,
 *   log?: (line: string) => void,
 * }} deps `send` posts one nag and returns the Discord message id (webhook) or the
 *   ids of the main message and ping (bot); `ready` false = hold all nags (Discord not set up);
 *   `onChange` hears about every change made by create/update/act (the bot edits the reminder's message)
 */
export function createReminders({ secrets, send, ready = () => true, onChange = () => {}, now = () => new Date(), log = () => {} }) {
  const store = secrets.reminders;
  let timer;
  let running = false;

  const quietWindow = () => {
    const s = secrets.settings.get();
    return s.reminderQuietHours ? { start: s.reminderQuietStart, end: s.reminderQuietEnd } : null;
  };
  /** When a nag planned for `at` may actually go out. */
  const nagTime = (r, at) => (r.priority === 'critical' ? at : afterQuietHours(at, quietWindow()));

  /** Fields that (re)start an occurrence due at `dueAt`. */
  const startOccurrence = (r, dueAt) => ({ state: 'pending', dueAt: iso(dueAt), nagCount: 0, snoozedUntil: null, nextNagAt: iso(nagTime(r, dueAt)) });

  function mustGet(id) {
    const r = store.get(String(id ?? ''));
    if (!r) throw new HttpError(404, `no reminder ${id}`);
    return r;
  }

  /**
   * Compare-and-set with a few retries: `change(row)` returns the fields to
   * write, or null for "nothing to do". A change made between the read and the
   * write (another process) makes it read again and decide again.
   */
  function casLoop(id, change) {
    for (let i = 0; i < 5; i++) {
      const r = mustGet(id);
      const fields = change(r);
      if (!fields) return { changed: false, reminder: r };
      const next = store.update(r.id, r.version, fields);
      if (next) return { changed: true, reminder: next };
    }
    throw new HttpError(409, `reminder ${id} keeps changing; try again`);
  }

  /** Send one nag for a reminder whose next nag time has come. */
  async function nagOne(r) {
    const at = now();
    if (!REMINDER_OPEN_STATES.includes(r.state) || r.state === 'quiet') {
      store.update(r.id, r.version, { nextNagAt: null });
      return 'skipped';
    }
    if (r.nagMinutes === null) {
      // Digest only: becomes an open, quiet item when due.
      store.update(r.id, r.version, { state: 'quiet', nextNagAt: null, snoozedUntil: null });
      return 'quiet';
    }
    const allowed = nagTime(r, at);
    if (allowed > at) {
      // Quiet hours began after this nag was planned (or the window changed).
      store.update(r.id, r.version, { nextNagAt: iso(allowed) });
      return 'held';
    }
    const claimed = store.update(r.id, r.version, {
      state: 'nagging',
      snoozedUntil: null,
      nagCount: r.nagCount + 1,
      lastNagAt: iso(at),
      nextNagAt: iso(nagTime(r, new Date(at.getTime() + r.nagMinutes * MIN))),
    });
    if (!claimed) return 'lost'; // someone pressed a button or another ticker took it
    try {
      const sent = await send(claimed, nagText(claimed));
      const ids = typeof sent === 'object' && sent ? sent : { messageId: sent ?? null };
      store.note(claimed.id, {
        discordMessageId: ids.messageId ?? null,
        ...(ids.pingId !== undefined ? { discordPingId: ids.pingId } : {}),
        ...(ids.channelId !== undefined ? { discordChannelId: ids.channelId } : {}),
        lastError: null,
      });
      return 'sent';
    } catch (err) {
      store.note(claimed.id, { lastError: String(err.message ?? err).slice(0, 300) });
      log(`reminders: ${claimed.id}: send failed: ${err.message}`);
      // Try again soon, unless a button press changed the reminder meanwhile.
      if (claimed.nagMinutes * MIN > RETRY_MS) store.update(claimed.id, claimed.version, { nextNagAt: iso(new Date(at.getTime() + RETRY_MS)) });
      return 'failed';
    }
  }

  async function tick() {
    if (running) return { skipped: true };
    if (!ready()) return { notReady: true };
    running = true;
    const out = { sent: 0, failed: 0, held: 0, quiet: 0 };
    try {
      for (const r of store.due(iso(now()), NAGS_PER_TICK)) {
        try {
          const result = await nagOne(r);
          if (result in out) out[result]++;
        } catch (err) {
          log(`reminders: ${r.id}: ${err.message}`);
        }
      }
      return out;
    } finally {
      running = false;
    }
  }

  const kick = () => {
    if (timer) setTimeout(() => tick().catch((err) => log(`reminders: ${err.message}`)), 0).unref?.();
  };

  /** Tell the bot (never throws: the change is already saved). */
  const changed = (r, via) => {
    try {
      Promise.resolve(onChange(r, via)).catch((err) => log(`reminders: ${r.id}: after change: ${err.message}`));
    } catch (err) {
      log(`reminders: ${r.id}: after change: ${err.message}`);
    }
  };

  const api = {
    tick,

    /**
     * @param {{ text: string, dueAt: string | Date, priority?: string, nagMinutes?: number | null, repeat?: { every?: number, unit: string } | null, links?: unknown[], source?: string, sourceRef?: string }} input
     */
    create(input = /** @type {any} */ ({})) {
      const text = cleanText(input.text);
      const dueAt = cleanDate(input.dueAt, 'dueAt');
      const priority = input.priority ?? 'normal';
      if (!PRIORITIES.includes(priority)) throw new HttpError(400, `priority: one of ${PRIORITIES.join(', ')}`);
      const nagMinutes = input.nagMinutes === undefined ? DEFAULT_NAG_MINUTES[priority] : cleanNagMinutes(input.nagMinutes);
      const source = input.source ?? 'manual';
      if (!REMINDER_SOURCES.includes(source)) throw new HttpError(400, `source: one of ${REMINDER_SOURCES.join(', ')}`);
      const base = { text, priority, nagMinutes, repeat: cleanRepeat(input.repeat), links: cleanLinks(input.links) };
      const r = store.add({
        id: `rem_${randomBytes(6).toString('hex')}`,
        ...base,
        ...startOccurrence(base, dueAt),
        source,
        sourceRef: input.sourceRef ? String(input.sourceRef).slice(0, 200) : null,
      });
      kick();
      changed(r, source);
      return r;
    },

    get: (id) => mustGet(id),

    /** Open reminders by default; pass states to see closed ones. */
    list: (f = {}) => store.list(f),

    /**
     * Edit text, time, priority, interval, repeat or links. A new due time
     * starts the occurrence again (nag count back to 0).
     */
    update(id, patch = {}, { via = 'manual' } = {}) {
      const result = casLoop(id, (r) => {
        if (CLOSED.includes(r.state)) throw new HttpError(409, `reminder ${id} is ${r.state}`);
        const f = {};
        if (patch.text !== undefined) f.text = cleanText(patch.text);
        if (patch.links !== undefined) f.links = cleanLinks(patch.links);
        if (patch.repeat !== undefined) f.repeat = cleanRepeat(patch.repeat);
        if (patch.priority !== undefined) {
          if (!PRIORITIES.includes(patch.priority)) throw new HttpError(400, `priority: one of ${PRIORITIES.join(', ')}`);
          f.priority = patch.priority;
          // An interval that was the old priority's default follows the new priority.
          if (patch.nagMinutes === undefined && r.nagMinutes === DEFAULT_NAG_MINUTES[r.priority]) f.nagMinutes = DEFAULT_NAG_MINUTES[patch.priority];
        }
        if (patch.nagMinutes !== undefined) f.nagMinutes = cleanNagMinutes(patch.nagMinutes);
        const next = { ...r, ...f };
        if (patch.dueAt !== undefined) Object.assign(f, startOccurrence(next, cleanDate(patch.dueAt, 'dueAt')));
        else if (r.state === 'quiet' && patch.nagMinutes != null) {
          // An explicit interval resumes delivery just like the Discord interval button.
          f.state = 'nagging';
          f.nextNagAt = iso(nagTime(next, new Date(now().getTime() + next.nagMinutes * MIN)));
        } else if (r.state === 'nagging' && (f.nagMinutes !== undefined || f.priority !== undefined)) {
          f.nextNagAt = next.nagMinutes === null ? null : iso(nagTime(next, new Date((r.lastNagAt ? new Date(r.lastNagAt) : now()).getTime() + next.nagMinutes * MIN)));
          if (next.nagMinutes === null) f.state = 'quiet';
        }
        return Object.keys(f).length ? f : null;
      });
      if (result.changed) {
        kick();
        changed(result.reminder, via);
      }
      return result;
    },

    /**
     * A button or command: done | seen | snooze | quiet (stop nagging) | cancel | interval.
     * `expect.dueAt` (the occurrence the button was made for) or `expect.version`:
     * a press that no longer matches changes nothing, so two presses of Done
     * never skip two occurrences.
     * @param {string} id
     * @param {string} action
     * @param {{ until?: string | Date, minutes?: number, nagMinutes?: number | null, expect?: { dueAt?: string, version?: number }, via?: string }} [opts]
     */
    act(id, action, opts = {}) {
      if (!REMINDER_ACTIONS.includes(action)) throw new HttpError(400, `action: one of ${REMINDER_ACTIONS.join(', ')}`);
      const at = now();
      let until;
      if (action === 'snooze') {
        until = opts.until !== undefined ? cleanDate(opts.until, 'until') : new Date(at.getTime() + Number(opts.minutes) * MIN);
        if (Number.isNaN(until.getTime()) || until <= at) throw new HttpError(400, 'snooze: a time in the future (until) or a number of minutes');
        if (until.getTime() - at.getTime() > SNOOZE_MAX) throw new HttpError(400, 'snooze: at most a year');
      }
      const nagMinutes = action === 'interval' ? cleanNagMinutes(opts.nagMinutes) : undefined;
      const result = casLoop(id, (r) => {
        if (opts.expect?.dueAt !== undefined && opts.expect.dueAt !== r.dueAt) return null;
        if (opts.expect?.version !== undefined && opts.expect.version !== r.version) return null;
        if (CLOSED.includes(r.state)) return null;
        switch (action) {
          case 'done':
          case 'seen':
            if (r.repeat) return startOccurrence(r, nextOccurrence(new Date(r.dueAt), r.repeat, at));
            return { state: action, nextNagAt: null, snoozedUntil: null, closedAt: iso(at) };
          case 'cancel':
            return { state: 'cancelled', nextNagAt: null, snoozedUntil: null, closedAt: iso(at) };
          case 'quiet':
            return r.state === 'quiet' ? null : { state: 'quiet', nextNagAt: null, snoozedUntil: null };
          case 'snooze':
            return { state: 'snoozed', snoozedUntil: iso(until), nextNagAt: iso(nagTime(r, until)) };
          case 'interval': {
            const f = { nagMinutes };
            // A quiet or nagging item starts nagging at the new interval; a pending or snoozed one keeps its time.
            if (r.state === 'quiet' || r.state === 'nagging') {
              if (nagMinutes === null) Object.assign(f, { state: 'quiet', nextNagAt: null });
              else Object.assign(f, { state: 'nagging', nextNagAt: iso(nagTime(r, new Date(at.getTime() + nagMinutes * MIN))) });
            }
            return f;
          }
        }
        return null;
      });
      if (result.changed) {
        kick();
        changed(result.reminder, opts.via ?? 'manual');
      }
      return result;
    },

    /** Record ids/errors of the reminder's Discord messages (no state change). */
    note: (id, fields) => store.note(id, fields),

    status: () => ({ running, counts: store.counts() }),

    start() {
      if (timer) return;
      timer = setInterval(() => tick().catch((err) => log(`reminders: ${err.message}`)), TICK_MS);
      timer.unref?.();
      setTimeout(() => tick().catch((err) => log(`reminders: ${err.message}`)), 5_000).unref?.();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
  };
  return api;
}
